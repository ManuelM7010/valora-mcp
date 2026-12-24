import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import { createClient } from "@supabase/supabase-js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const VALORA_USER_ID = process.env.VALORA_USER_ID;
const MCP_API_KEY = process.env.MCP_API_KEY;
const PORT = Number(process.env.PORT) || 3000;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !VALORA_USER_ID || !MCP_API_KEY) {
  console.error("Faltan variables de entorno requeridas en el servidor MCP.");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

function createValoraMcpServer() {
  const server = new McpServer({
    name: "valora-mcp",
    version: "1.0.0",
  });

  // 1. Crear borrador en Bandeja (Human-in-the-Loop)
  server.tool(
    "crear_borrador_transaccion",
    "Crea una transacción en estado 'borrador' en la Bandeja de Valora para revisión manual.",
    {
      concept: z.string().min(1).describe("Concepto o comercio"),
      amount_cents: z.number().int().positive().describe("Monto en centavos enteros (ej. $10.50 = 1050)"),
      type: z.enum(["gasto", "ingreso", "transferencia"]).describe("Tipo de movimiento"),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Fecha YYYY-MM-DD"),
      external_ref: z.string().min(1).describe("Identificador único para evitar duplicados"),
      origin: z.string().default("mcp").describe("Origen del borrador (ej. mcp, email, alert)"),
      notes: z.string().optional().describe("Notas opcionales"),
    },
    async ({ concept, amount_cents, type, date, external_ref, origin, notes }) => {
      const { data: existing, error: checkError } = await supabase
        .from("transactions")
        .select("id, concept, amount_cents, status")
        .eq("user_id", VALORA_USER_ID)
        .eq("external_ref", external_ref)
        .maybeSingle();

      if (checkError) {
        return { content: [{ type: "text", text: `Error verificando duplicado: ${checkError.message}` }], isError: true };
      }
      if (existing) {
        return {
          content: [{ type: "text", text: `Omitido: ya existe un movimiento con external_ref '${external_ref}' (ID: ${existing.id}, estado: ${existing.status}).` }],
        };
      }

      const { data, error } = await supabase
        .from("transactions")
        .insert({
          user_id: VALORA_USER_ID,
          concept,
          amount_cents,
          type,
          date,
          status: "borrador",
          origin,
          external_ref,
          notes: notes ?? null,
        })
        .select("id, concept, amount_cents, status")
        .single();

      if (error) {
        return { content: [{ type: "text", text: `Error creando borrador: ${error.message}` }], isError: true };
      }

      return {
        content: [{ type: "text", text: `Borrador creado en Bandeja: ${data.concept} por $${(data.amount_cents / 100).toFixed(2)} (ID: ${data.id}).` }],
      };
    }
  );

  // 2. Resumen patrimonial y borradores pendientes
  server.tool(
    "consultar_resumen_patrimonial",
    "Consulta cuentas, tarjetas de crédito y cantidad de borradores pendientes.",
    {},
    async () => {
      const [accountsRes, cardsRes, draftsRes] = await Promise.all([
        supabase
          .from("accounts")
          .select("id, name, type, bank_name, initial_balance_cents, is_active")
          .eq("user_id", VALORA_USER_ID),
        supabase
          .from("credit_cards")
          .select("id, name, bank, network, last4_digits, limit_cents, initial_used_balance_cents, is_active")
          .eq("user_id", VALORA_USER_ID),
        supabase
          .from("transactions")
          .select("id", { count: "exact", head: true })
          .eq("user_id", VALORA_USER_ID)
          .eq("status", "borrador"),
      ]);

      const error = accountsRes.error || cardsRes.error || draftsRes.error;
      if (error) {
        return { content: [{ type: "text", text: `Error leyendo datos: ${error.message}` }], isError: true };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                cuentas: accountsRes.data ?? [],
                tarjetas: cardsRes.data ?? [],
                borradores_pendientes: draftsRes.count ?? 0,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 3. Ciclos de tarjetas
  server.tool(
    "consultar_ciclo_tarjetas",
    "Obtiene límite, saldo inicial utilizado, día de corte y día de pago de las tarjetas.",
    {},
    async () => {
      const { data, error } = await supabase
        .from("credit_cards")
        .select("id, name, bank, network, last4_digits, limit_cents, initial_used_balance_cents, cut_off_day, payment_due_day, usual_payment_day")
        .eq("user_id", VALORA_USER_ID);

      if (error) {
        return { content: [{ type: "text", text: `Error leyendo tarjetas: ${error.message}` }], isError: true };
      }

      return { content: [{ type: "text", text: JSON.stringify(data ?? [], null, 2) }] };
    }
  );

  return server;
}

const app = express();
app.use(express.json());

function requireApiKey(req: Request, res: Response, next: NextFunction) {
  const auth = req.headers.authorization;
  if (!auth || auth !== `Bearer ${MCP_API_KEY}`) {
    res.status(401).json({ error: "No autorizado" });
    return;
  }
  next();
}

app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "valora-mcp" });
});

app.post("/mcp", requireApiKey, async (req, res) => {
  try {
    const server = createValoraMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("Error en /mcp:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Error interno del servidor MCP" });
    }
  }
});

app.listen(PORT, () => {
  console.log(`Valora MCP escuchando en puerto ${PORT}`);
});

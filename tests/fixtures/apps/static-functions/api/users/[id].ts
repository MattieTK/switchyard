import type { IncomingMessage, ServerResponse } from "node:http";
import { greeting } from "../_lib/greeting.ts";

type Req = IncomingMessage & { query: Record<string, string>; body: unknown; cookies: Record<string, string> };
type Res = ServerResponse & { status(code: number): Res; json(value: unknown): Res };

export default function handler(req: Req, res: Res) {
  res.status(req.method === "POST" ? 201 : 200).json({
    message: greeting(`user ${req.query.id}`),
    body: req.body ?? null,
    session: req.cookies.session ?? null,
  });
}

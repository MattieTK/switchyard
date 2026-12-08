import { waitUntil } from "@vercel/functions";

export function GET() {
  waitUntil(Promise.resolve());
  return Response.json({ items: ["a", "b"] });
}

export async function POST(request: Request) {
  return Response.json({ created: await request.json() }, { status: 201 });
}

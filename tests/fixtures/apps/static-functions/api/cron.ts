export function GET(request: Request) {
  console.log(`cron by ${request.headers.get("user-agent")} with ${request.headers.get("authorization")}`);
  return new Response("done");
}

import { next, rewrite } from "@vercel/functions";

export const config = { matcher: ["/secret/:path*", "/about", "/old-about"] };

export default function middleware(request: Request) {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith("/secret")) return new Response("Sign in first", { status: 401 });
  if (pathname === "/old-about") return rewrite(new URL("/about", request.url));
  return next({ headers: { "x-from-middleware": "yes" } });
}

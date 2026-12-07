// Just enough of the Deno global for `tsc` to typecheck the edge functions from Node.
// The real runtime is Supabase Edge (Deno).
declare namespace Deno {
  function serve(handler: (req: Request) => Response | Promise<Response>): unknown;
  const env: { get(key: string): string | undefined };
}

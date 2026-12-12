// JSON answers of the local server (src/bun/server.ts and its smoke-run routes).

export const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});

export const fail = (status: number, message: string) => json({ error: message }, status);

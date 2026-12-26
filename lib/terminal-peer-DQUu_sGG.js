const peers = /* @__PURE__ */ new WeakMap();
/** The local terminal is an in-process Host client. Connection owns the scope
* and disposes it with the reading Cordis Context. Never accept a wire peer. */
function terminalPeer(ctx) {
	const current = peers.get(ctx);
	if (current) return current;
	const connection = ctx.get?.("connection") ?? (Object.hasOwn(ctx, "connection") ? ctx.connection : void 0);
	if (typeof connection?.createPeer !== "function") throw new Error("Terminal Connection is unavailable");
	const peer = connection.createPeer({ principal: { kind: "owner" } });
	peers.set(ctx, peer);
	return peer;
}
/** Bind at the transport boundary so a retained terminal request cannot
* substitute a caller or outlive the owning connection. */
function terminalGateway(ctx) {
	return {
		invoke: (request) => ctx.typertGateway.invoke({
			...request,
			peer: terminalPeer(ctx)
		}),
		stream: (request) => ctx.typertGateway.stream({
			...request,
			peer: terminalPeer(ctx)
		})
	};
}

export { terminalPeer as n, terminalGateway as t };
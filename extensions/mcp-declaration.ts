// ctx.tools is the authority for nested calls, not a list of provider-safe declarations.
// Pi's native mcp__ names retain that prefix even when hashed. Exposure alone cannot
// distinguish an unsafe schema from a perfectly declarable codemode/deferred tool.
const propertyName = /^[a-zA-Z0-9_.-]{1,64}$/;
const literals = new Set(['const', 'enum', 'default', 'examples']);

// Match Pi 1.9's isMcpInputSchemaDeclarable without depending on its internal pi-mcp package.
function declarable(schema: unknown): boolean {
	if (Array.isArray(schema)) return schema.every(declarable);
	if (!schema || typeof schema !== 'object') return true;
	return Object.entries(schema).every(([key, value]) => {
		if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
			return Object.entries(value).every(([name, child]) => propertyName.test(name) && declarable(child));
		}
		return literals.has(key) || declarable(value);
	});
}

export function childDeclarationError(tool: { name: string; parameters: unknown }): string | undefined {
	if (tool.name.startsWith('mcp__') && !declarable(tool.parameters)) {
		return `MCP tool ${tool.name} cannot be declared to a child model. Leave it to the top-level caller (Code Mode if available), subject to normal host permissions.`;
	}
}

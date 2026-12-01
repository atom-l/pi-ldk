import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AutocompleteProvider } from '@earendil-works/pi-tui';

/** Capture Pi's provider once per session without changing the main editor. */
export function fileAutocompleteSource() {
	let current: AutocompleteProvider | undefined;
	return {
		capture(ctx: ExtensionContext) {
			current = undefined;
			// Older/minimal hosts without this optional UI capability keep plain editing.
			if (typeof ctx.ui?.addAutocompleteProvider !== 'function') return;
			ctx.ui.addAutocompleteProvider((provider) => {
				current = provider;
				return provider;
			});
		},
		get(): AutocompleteProvider | undefined {
			const provider = current;
			if (!provider) return undefined;
			// Share Pi's file search and insertion behavior, but not chat commands,
			// prompt history or custom non-@ completion in a reply form.
			return {
				async getSuggestions(lines, cursorLine, cursorCol, options) {
					const suggestions = await provider.getSuggestions(lines, cursorLine, cursorCol, options);
					return suggestions?.prefix.startsWith('@') ? suggestions : null;
				},
				applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
					return provider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
				},
				shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
					return provider.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
				},
			};
		},
	};
}

export type FileAutocompleteSource = ReturnType<typeof fileAutocompleteSource>;

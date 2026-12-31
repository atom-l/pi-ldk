import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** A catalog refresh can change supported levels without replacing the session's model object. */
export function currentSessionModel(ctx: ExtensionContext) {
  const selected = ctx.model;
  if (!selected) return undefined;
  return ctx.modelRegistry.find?.(selected.provider, selected.id) ?? selected;
}

// Catalog strings are display data, including when supplied by a remote provider.
export function inlineLabel(value: string): string {
  return JSON.stringify(value).slice(1, -1).replace(/[<>\u007f-\u009f\u2028\u2029]/gu,
    ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Direct registry calls bypass Pi's agent prompt builder. Name the selected
 * model without inheriting the parent prompt or guessing a virtual model's route. */
export function withModelIdentity(prompt: string, model: Pick<Model<Api>, "provider" | "id" | "name">): string {
  if (!model.provider || !model.id) return prompt;
  const name = model.name && model.name !== model.id ? ` (${inlineLabel(model.name)})` : "";
  return `${prompt}\n\n<model>\nSelected model for this request: ${inlineLabel(model.provider)}/${inlineLabel(model.id)}${name}.\n</model>`;
}

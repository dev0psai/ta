// The "@earendil-works/pi-ai" module extensions see (as pi 1.10's pi-ai-extension-view): pi-ai's
// compat entry plus TypeBox's Type (pi-ai's main entry no longer re-exports it) and a StringEnum
// built with TypeBox. Plugins importing `Type` from pi-ai (pi's examples do) got undefined before.
import { Type } from "typebox";
export * from "@earendil-works/pi-ai/compat";
export { Type };

/** A string enum schema that works with Google's API and other providers without anyOf/const. */
export function StringEnum<T extends readonly string[]>(values: T, options?: { description?: string; default?: T[number] }) {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: values,
		...(options?.description && { description: options.description }),
		...(options?.default && { default: options.default }),
	});
}

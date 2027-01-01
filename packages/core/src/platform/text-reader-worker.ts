import { recognizeTextInImage } from "./macos-ffi/vision.js";
import type { TextReaderReply } from "./text-reader.js";

process.on("message", (message: { readonly id: number; readonly image: Uint8Array }) => {
	let texts: TextReaderReply["texts"];
	try {
		texts = recognizeTextInImage(Buffer.from(message.image));
	} catch {
		texts = undefined;
	}
	const reply: TextReaderReply = { id: message.id, texts };
	process.send?.(reply);
});
process.on("disconnect", () => process.exit(0));

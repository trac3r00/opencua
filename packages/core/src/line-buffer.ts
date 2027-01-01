export class LineBuffer {
	private fragments: string[] = [];

	push(chunk: string): string[] {
		const lines: string[] = [];
		let start = 0;

		while (true) {
			const newline = chunk.indexOf("\n", start);
			if (newline === -1) {
				const fragment = chunk.slice(start);
				if (fragment.length > 0) {
					this.fragments.push(fragment);
				}
				return lines;
			}

			const fragment = chunk.slice(start, newline);
			if (this.fragments.length > 0) {
				if (fragment.length > 0) {
					this.fragments.push(fragment);
				}
				lines.push(this.fragments.join(""));
				this.fragments = [];
			} else {
				lines.push(fragment);
			}
			start = newline + 1;
		}
	}
}

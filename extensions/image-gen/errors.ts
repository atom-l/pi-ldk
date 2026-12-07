/** Only this classification crosses the /imagine receipt boundary. The Error's
 * message is still the detailed diagnostic for the TUI and generate_image. */
export type ImageIssue =
	| { code: 'provider_http' | 'download_http'; status: number }
	| { code: 'invalid_response' | 'no_images' | 'config_error' | 'model_unavailable' | 'invalid_options' |
		'download_failed' | 'save_failed' | 'generation_failed' | 'cancelled' };

export class ImageFailure extends Error {
	readonly issue: ImageIssue;
	constructor(issue: ImageIssue, message: string | undefined) {
		super(message);
		this.issue = issue;
	}
}

export function issueOf(error: unknown, fallback: ImageIssue = { code: 'generation_failed' }): ImageIssue {
	return error instanceof ImageFailure ? error.issue : fallback;
}

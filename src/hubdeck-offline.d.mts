export function publishOfflineTiles(
	keys: readonly { device: string; context: string }[],
	image: string,
	signal: AbortSignal,
	dataDir?: string,
): Promise<void>;

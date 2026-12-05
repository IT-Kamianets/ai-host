// The electron module is provided by the desktop app at runtime; this package does not depend on it.
declare module 'electron' {
	const electron: {
		app: {
			getPath(name: 'userData'): string;
			on(event: 'before-quit', listener: () => void): void;
		};
	};
	export default electron;
}

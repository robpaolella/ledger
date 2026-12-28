declare module 'heic-decode' {
  interface HeicImage { width: number; height: number }
  type HeicImages = HeicImage[] & { dispose(): void };
  function decode(options: { buffer: Buffer | Uint8Array }): Promise<{ width: number; height: number }>;
  namespace decode {
    function all(options: { buffer: Buffer | Uint8Array }): Promise<HeicImages>;
  }
  export default decode;
}

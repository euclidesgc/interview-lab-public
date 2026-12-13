// pdfjs-dist ships no types for its worker module; it is imported only for its side effect (it sets
// `globalThis.pdfjsWorker`, which pdf.js uses instead of starting a nested worker).
declare module 'pdfjs-dist/build/pdf.worker.mjs';

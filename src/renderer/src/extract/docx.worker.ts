// DOCX text-extraction worker: mammoth (its browser build, picked by the bundler) turns the document
// into simple HTML, and textLayout turns that into lines. Loaded only when a DOCX is read.
import mammoth from 'mammoth';
import { extractDocxLayout, type MammothLike } from './extractCore.ts';
import { serveExtraction } from './workerShell.ts';

serveExtraction((req) => extractDocxLayout(mammoth as unknown as MammothLike, new Uint8Array(req.bytes)));

import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

export interface PdfPage {
  number: number;
  text: string;
}

export async function extractPdf(file: File, onProgress: (page: number, total: number) => void) {
  const data = await file.arrayBuffer();
  const header = new TextDecoder().decode(new Uint8Array(data, 0, Math.min(data.byteLength, 1024)));
  if (!/%PDF-\d\.\d/.test(header)) {
    throw new Error("Le fichier ne contient pas d’en-tête PDF. Télécharge l’original ou exporte le document au format PDF.");
  }
  const task = getDocument({ data });
  try {
    const document = await task.promise;
    const pages: PdfPage[] = [];
    for (let number = 1; number <= document.numPages; number++) {
      onProgress(number, document.numPages);
      const page = await document.getPage(number);
      const { items } = await page.getTextContent();
      const text = items
        .map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "")
        .join("")
        .trim();
      pages.push({ number, text });
      page.cleanup();
    }
    return pages;
  } catch (error) {
    const name = typeof error === "object" && error && "name" in error ? error.name : "";
    if (name === "InvalidPDFException") {
      throw new Error("Le PDF est incomplet ou endommagé. Télécharge-le à nouveau, puis vérifie qu’il s’ouvre dans Chrome.", { cause: error });
    }
    if (name === "PasswordException") {
      throw new Error("Le PDF est protégé par un mot de passe. Importe une copie que tu es autorisé à ouvrir sans mot de passe.", { cause: error });
    }
    throw error;
  } finally {
    await task.destroy();
  }
}

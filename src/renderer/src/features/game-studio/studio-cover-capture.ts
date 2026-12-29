import { clampExploreAspectRatio } from "@openbot/contracts/studio-explore";
import type { CaptureStudioCover } from "@openbot/ui/features/game-studio/ShareGameDialog";
import type { StudioProjectPort } from "./studio-project-port";

const COVER_MAX_WIDTH = 960;
const COVER_QUALITY = 0.86;

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

function stageElement(projectId: string): HTMLElement | null {
  const container = document.getElementById(`studio-preview-${projectId}`);
  const root = container ?? document;
  return (
    root.querySelector<HTMLElement>(".game-player-stage iframe") ??
    root.querySelector<HTMLElement>(".game-player-stage")
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

export function createStudioCoverCapture(
  capture: StudioProjectPort["capture"],
  selectedProjectId: () => string | null,
): CaptureStudioCover | undefined {
  if (!capture) return undefined;
  return async () => {
    const projectId = selectedProjectId();
    if (!projectId) return null;
    const element = stageElement(projectId);
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width < 16 || rect.height < 16) return null;

    const overlays = [
      ...document.querySelectorAll<HTMLElement>(
        '[role="dialog"], [role="alertdialog"], .ui-dialog-overlay, [data-kb-backdrop]',
      ),
    ];
    const previousVisibility = overlays.map((node) => node.style.visibility);
    let rawBytes: Uint8Array;
    try {
      for (const node of overlays) node.style.visibility = "hidden";
      await nextFrame();
      await nextFrame();
      rawBytes = await capture({
        x: Math.max(0, Math.round(rect.left)),
        y: Math.max(0, Math.round(rect.top)),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      });
    } finally {
      overlays.forEach((node, index) => {
        node.style.visibility = previousVisibility[index] ?? "";
      });
    }
    if (!rawBytes.length) return null;

    const bitmap = await createImageBitmap(new Blob([new Uint8Array(rawBytes)]));
    let width: number;
    let height: number;
    const canvas = document.createElement("canvas");
    try {
      const scale = Math.min(1, COVER_MAX_WIDTH / bitmap.width);
      width = Math.max(1, Math.round(bitmap.width * scale));
      height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(bitmap, 0, 0, width, height);
    } finally {
      bitmap.close();
    }

    const webpBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.84));
    const blob =
      webpBlob && webpBlob.type === "image/webp"
        ? webpBlob
        : await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", COVER_QUALITY));
    if (!blob) return null;
    const mimeType = blob.type === "image/webp" ? "image/webp" : "image/jpeg";
    const encodedBytes = new Uint8Array(await blob.arrayBuffer());
    const base64 = bytesToBase64(encodedBytes);
    return {
      base64,
      mimeType,
      aspectRatio: clampExploreAspectRatio(width / height),
      previewUrl: `data:${mimeType};base64,${base64}`,
    };
  };
}

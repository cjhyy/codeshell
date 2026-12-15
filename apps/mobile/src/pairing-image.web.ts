import { phoneText } from "./phone-messages";
import jsQR from "jsqr";

/** Decode locally so a phone on a LAN can pair without an external decoder service. */
export async function pairingImageCodes(uri: string): Promise<string[]> {
  const image = new Image();
  image.src = uri;
  await image.decode();
  const scale = Math.min(1, 2048 / Math.max(image.width, image.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error(phoneText("pairingImageReadError"));
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  const code = jsQR(pixels.data, pixels.width, pixels.height);
  return code ? [code.data] : [];
}

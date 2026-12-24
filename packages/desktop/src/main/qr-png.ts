/** A PNG QR code of `text`, sized for a chat image. */
export async function renderQrPng(text: string): Promise<Uint8Array> {
  const { default: QRCode } = await import("qrcode");
  return QRCode.toBuffer(text, { type: "png", width: 512, margin: 2 });
}

import { scanFromURLAsync } from "expo-camera";

export async function pairingImageCodes(uri: string): Promise<string[]> {
  const codes = await scanFromURLAsync(uri, ["qr"]);
  return codes.map(({ data }) => data);
}

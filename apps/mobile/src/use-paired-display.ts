import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import { PairedDisplayStore, usePairedDisplayStore } from "./paired-display";

// Web without a secure origin has no SubtleCrypto: the digest rejects and that identity's
// choices then live in memory for this run only.
const paired = new PairedDisplayStore(AsyncStorage, (text) =>
  Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text, {
    encoding: Crypto.CryptoEncoding.HEX,
  }),
);

/** `owner`: displayOwner() of the authorized connection, otherwise undefined. */
export function usePairedDisplay(owner: string | undefined) {
  return usePairedDisplayStore(paired, owner);
}

/** Explicit revoke or "forget this computer" for one identity. */
export function forgetPairedDisplay(owner: string) {
  return paired.forget(owner);
}

/** Sign-out: forget every identity on this phone. */
export function forgetAllPairedDisplay() {
  return paired.forgetAll();
}

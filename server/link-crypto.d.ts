export function toText(bytes: Uint8Array): string
export function toBytes(s: string): Uint8Array
export function randomText(n?: number): string
export function importSecret(secret: string): Promise<CryptoKey>
export function roomOf(token: string): Promise<string>
export function openChannel(key: CryptoKey, side: 'pc' | 'device', deviceNonce: string, pcNonce: string): Promise<{
  seal(value: unknown): Promise<string[]>
  open(line: string, cap?: number): Promise<unknown>
}>

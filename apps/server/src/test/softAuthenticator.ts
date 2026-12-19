import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoCBOR } from "@simplewebauthn/server/helpers";

// A passkey in software, for tests: it makes and uses one ES256 key as a platform authenticator would, with attestation
// "none". Each answer can be bent (another origin, another site, a counter that went back) to see the server refuse it.

const b64 = (bytes: Uint8Array | Buffer) => Buffer.from(bytes).toString("base64url");
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest();

const UP = 0x01;
const UV = 0x04;
const AT = 0x40;

export interface Bend {
  /** The page's address the browser reports, instead of the one asked of it. */
  origin?: string;
  /** The site the authenticator signs for, instead of the options' own. */
  rpId?: string;
  /** The signature counter to report, instead of the next one. */
  counter?: number;
}

export function softAuthenticator() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = randomBytes(16);
  let counter = 0;

  const authData = (rpId: string, flags: number, count: number, attested: boolean): Buffer => {
    const head = Buffer.alloc(5);
    head.writeUInt8(flags, 0);
    head.writeUInt32BE(count, 1);
    if (!attested) return Buffer.concat([sha256(rpId), head]);
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, "base64url")],
        [-3, Buffer.from(jwk.y!, "base64url")],
      ]),
    );
    const length = Buffer.alloc(2);
    length.writeUInt16BE(credentialId.length);
    return Buffer.concat([sha256(rpId), head, Buffer.alloc(16), length, credentialId, cose]);
  };

  const clientData = (type: string, challenge: string, origin: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

  return {
    id: b64(credentialId),
    create(options: PublicKeyCredentialCreationOptionsJSON, origin: string, bend: Bend = {}): RegistrationResponseJSON {
      const data = authData(bend.rpId ?? options.rp.id!, UP | UV | AT, 0, true);
      const attestation = isoCBOR.encode(
        new Map<string, unknown>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", data],
        ]) as never,
      );
      return {
        id: b64(credentialId),
        rawId: b64(credentialId),
        type: "public-key",
        response: {
          clientDataJSON: b64(clientData("webauthn.create", options.challenge, bend.origin ?? origin)),
          attestationObject: b64(attestation),
          transports: ["internal", "hybrid"],
        },
        clientExtensionResults: {},
      };
    },
    get(options: PublicKeyCredentialRequestOptionsJSON, origin: string, bend: Bend = {}): AuthenticationResponseJSON {
      counter += 1;
      const data = authData(bend.rpId ?? options.rpId!, UP | UV, bend.counter ?? counter, false);
      const client = clientData("webauthn.get", options.challenge, bend.origin ?? origin);
      const signature = sign("sha256", Buffer.concat([data, sha256(client)]), privateKey);
      return {
        id: b64(credentialId),
        rawId: b64(credentialId),
        type: "public-key",
        response: { clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(signature) },
        clientExtensionResults: {},
      };
    },
  };
}

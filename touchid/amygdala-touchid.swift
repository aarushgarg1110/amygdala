// amygdala's Touch ID helper (decision 47), built by `npm run add-touchid`. It wraps the key under
// a new Secure Enclave key and unwraps it after the owner approves (Touch ID, Apple Watch or the
// Mac password). The key travels only on stdin and stdout; no message ever holds it.
//
//   amygdala-touchid available
//   amygdala-touchid wrap FILE            key on stdin, no prompt
//   amygdala-touchid unwrap FILE [REASON] prompt, key on stdout
import CryptoKit
import Foundation
import LocalAuthentication
import Security

let MAX_INPUT_BYTES = 1024
let KEY_HEX_LENGTH = 64
let FILE_VERSION = 1
let WRAP_INFO = Data("amygdala-key-wrap-v1".utf8)
let DEFAULT_REASON = "unlock amygdala's key"
// The Secure Enclave and LocalAuthentication report token problems in this domain (the probe saw
// "corrupted objectID detected" for a blob that isn't this enclave's).
let TOKEN_ERROR_DOMAIN = "CryptoTokenKit"

enum Exit: Int32 {
    case ok = 0
    case badInput = 1
    case unavailable = 2
    case unusable = 3
    case exists = 4
    case noScreen = 5
    // The status /usr/bin/security gives a denied dialog, so both stores read alike.
    case canceled = 128
}

func finish(_ code: Exit, _ message: String? = nil) -> Never {
    if let message { FileHandle.standardError.write(Data((message + "\n").utf8)) }
    exit(code.rawValue)
}

struct KeyFile: Codable {
    let version: Int
    let enclave: String
    let enclaveSha256: String
    let sender: String
    let sealed: String
}

func hex(_ bytes: some Sequence<UInt8>) -> String {
    bytes.map { String(format: "%02x", $0) }.joined()
}

func wrappingKey(_ shared: SharedSecret) -> SymmetricKey {
    shared.hkdfDerivedSymmetricKey(
        using: SHA256.self, salt: Data(), sharedInfo: WRAP_INFO, outputByteCount: 32)
}

func keyFromStdin() -> Data {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard input.count <= MAX_INPUT_BYTES, var text = String(data: input, encoding: .utf8) else {
        finish(.badInput, "the key on stdin is longer than \(MAX_INPUT_BYTES) bytes or not text")
    }
    if text.hasSuffix("\n") { text.removeLast() }
    let isLowerHex = text.unicodeScalars.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
    guard text.count == KEY_HEX_LENGTH, isLowerHex else {
        finish(.badInput, "the key on stdin is not \(KEY_HEX_LENGTH) lower-case hex characters")
    }
    return Data(text.utf8)
}

// Owner-only, and never over an existing file: a temp file in the same folder, renamed into place
// only if FILE still doesn't exist, so a failure leaves nothing behind.
func writeOwnerOnly(_ data: Data, to path: String) {
    let temp = "\(path).tmp-\(getpid())"
    let fd = open(temp, O_WRONLY | O_CREAT | O_EXCL, 0o600)
    guard fd >= 0 else { finish(.badInput, "cannot write \(path): \(String(cString: strerror(errno)))") }
    let written = data.withUnsafeBytes { write(fd, $0.baseAddress, data.count) }
    let synced = fsync(fd) == 0
    close(fd)
    guard written == data.count, synced else {
        unlink(temp)
        finish(.badInput, "cannot write \(path)")
    }
    guard renamex_np(temp, path, UInt32(RENAME_EXCL)) == 0 else {
        unlink(temp)
        if errno == EEXIST { finish(.exists, "\(path) already exists: not overwritten") }
        finish(.badInput, "cannot write \(path): \(String(cString: strerror(errno)))")
    }
}

func available() -> Never {
    guard SecureEnclave.isAvailable else { finish(.unavailable, "this Mac has no Secure Enclave") }
    var error: NSError?
    guard LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
        finish(.unavailable, "this Mac can't confirm its owner: \(error?.localizedDescription ?? "unknown")")
    }
    print("available")
    finish(.ok)
}

func wrap(_ path: String) -> Never {
    if FileManager.default.fileExists(atPath: path) { finish(.exists, "\(path) already exists: not overwritten") }
    let key = keyFromStdin()
    guard SecureEnclave.isAvailable else { finish(.unavailable, "this Mac has no Secure Enclave") }
    var error: Unmanaged<CFError>?
    guard let control = SecAccessControlCreateWithFlags(
        nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error)
    else { finish(.unavailable, "no access control: \(error!.takeRetainedValue().localizedDescription)") }
    let file: KeyFile
    do {
        let enclave = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: control)
        let ephemeral = P256.KeyAgreement.PrivateKey()
        let sealed = try AES.GCM.seal(
            key, using: wrappingKey(try ephemeral.sharedSecretFromKeyAgreement(with: enclave.publicKey)))
        guard let combined = sealed.combined else { finish(.badInput, "AES-GCM gave no combined box") }
        file = KeyFile(
            version: FILE_VERSION,
            enclave: enclave.dataRepresentation.base64EncodedString(),
            enclaveSha256: hex(SHA256.hash(data: enclave.dataRepresentation)),
            sender: ephemeral.publicKey.rawRepresentation.base64EncodedString(),
            sealed: combined.base64EncodedString())
    } catch {
        finish(.unavailable, "the Secure Enclave refused to make a key: \(error.localizedDescription)")
    }
    guard let data = try? JSONEncoder().encode(file) else { finish(.badInput, "cannot encode \(path)") }
    writeOwnerOnly(data, to: path)
    finish(.ok)
}

func exitFor(_ error: Error) -> (Exit, String) {
    let ns = error as NSError
    if ns.domain == LAErrorDomain {
        switch LAError.Code(rawValue: ns.code) {
        case .userCancel, .systemCancel, .appCancel, .authenticationFailed, .biometryLockout:
            return (.canceled, "the prompt was canceled or failed")
        case .notInteractive:
            return (.noScreen, "there is no screen to show the prompt on")
        case .passcodeNotSet:
            return (.unavailable, "this Mac has no login password to fall back on")
        default:
            return (.badInput, "authentication failed: \(ns.localizedDescription)")
        }
    }
    if ns.domain == TOKEN_ERROR_DOMAIN || error is CryptoKitError {
        return (.unusable, "this Mac's Secure Enclave can't use the key file: \(ns.localizedDescription)")
    }
    return (.badInput, "unwrap failed: \(ns.localizedDescription)")
}

func unwrap(_ path: String, _ reason: String) -> Never {
    guard let data = FileManager.default.contents(atPath: path) else { finish(.unusable, "cannot read \(path)") }
    guard let file = try? JSONDecoder().decode(KeyFile.self, from: data), file.version == FILE_VERSION,
          let blob = Data(base64Encoded: file.enclave), let sender = Data(base64Encoded: file.sender),
          let sealed = Data(base64Encoded: file.sealed)
    else { finish(.unusable, "\(path) is not a version \(FILE_VERSION) key file") }
    // CryptoKit traps (an uncatchable crash) on a damaged blob, so it only ever sees an intact one.
    guard hex(SHA256.hash(data: blob)) == file.enclaveSha256 else {
        finish(.unusable, "\(path) is damaged: its enclave key fails its checksum")
    }
    let context = LAContext()
    context.localizedReason = reason.isEmpty ? DEFAULT_REASON : reason
    do {
        let enclave = try SecureEnclave.P256.KeyAgreement.PrivateKey(
            dataRepresentation: blob, authenticationContext: context)
        let shared = try enclave.sharedSecretFromKeyAgreement(
            with: P256.KeyAgreement.PublicKey(rawRepresentation: sender))
        let key = try AES.GCM.open(AES.GCM.SealedBox(combined: sealed), using: wrappingKey(shared))
        FileHandle.standardOutput.write(key + Data("\n".utf8))
        finish(.ok)
    } catch {
        let (code, message) = exitFor(error)
        finish(code, message)
    }
}

let args = CommandLine.arguments
switch (args.count > 1 ? args[1] : "", args.count) {
case ("available", 2): available()
case ("wrap", 3): wrap(args[2])
case ("unwrap", 3): unwrap(args[2], "")
case ("unwrap", 4): unwrap(args[2], args[3])
default: finish(.badInput, "usage: amygdala-touchid available | wrap FILE | unwrap FILE [REASON]")
}

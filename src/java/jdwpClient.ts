import net from "node:net";
import type { JdwpRedefineClassInput, JdwpRedefineResult } from "../types.js";

const JDWP_HANDSHAKE = Buffer.from("JDWP-Handshake", "ascii");
const JDWP_REPLY_FLAG = 0x80;

// JDWP Command Set 1: VirtualMachine
const CMD_SET_VM = 1;
const CMD_VM_CLASSES_BY_SIGNATURE = 2;
const CMD_VM_ID_SIZES = 7;
const CMD_VM_REDEFINE_CLASSES = 18;

/**
 * JDWP error codes from the JVM Tool Interface / JDWP specification that indicate
 * structural class modifications unsupported by Standard JVM HotSwap.
 */
export const JDWP_STRUCTURAL_ERROR_CODES: Record<number, { name: string; description: string }> = {
  63: {
    name: "ADD_METHOD_NOT_IMPLEMENTED",
    description: "Adding a new method is not supported by Standard JVM HotSwap.",
  },
  64: {
    name: "SCHEMA_CHANGE_NOT_IMPLEMENTED",
    description: "Adding, removing, or changing fields (class schema) is not supported by Standard JVM HotSwap.",
  },
  66: {
    name: "HIERARCHY_CHANGE_NOT_IMPLEMENTED",
    description: "Changing superclass or implemented interfaces is not supported by Standard JVM HotSwap.",
  },
  67: {
    name: "DELETE_METHOD_NOT_IMPLEMENTED",
    description: "Deleting an existing method is not supported by Standard JVM HotSwap.",
  },
  68: {
    name: "UNSUPPORTED_VERSION",
    description: "Target bytecode classfile version is unsupported by the running JVM.",
  },
  69: {
    name: "NAMES_DONT_MATCH",
    description: "New classfile name does not match the loaded class name.",
  },
  70: {
    name: "CLASS_MODIFIERS_CHANGE_NOT_IMPLEMENTED",
    description: "Changing class modifiers (e.g. public/final/abstract) is not supported by Standard JVM HotSwap.",
  },
  71: {
    name: "METHOD_MODIFIERS_CHANGE_NOT_IMPLEMENTED",
    description: "Changing method modifiers (e.g. static/private/synchronized) is not supported by Standard JVM HotSwap.",
  },
};

export const JDWP_ERROR_NAMES: Record<number, string> = {
  0: "NONE",
  20: "INVALID_OBJECT",
  21: "INVALID_CLASS",
  22: "CLASS_NOT_PREPARED",
  60: "INVALID_CLASS_FORMAT",
  61: "CIRCULAR_CLASS_DEFINITION",
  62: "FAILS_VERIFICATION",
  65: "INVALID_TYPESTATE",
  99: "NOT_IMPLEMENTED",
  100: "NULL_POINTER",
  112: "VM_DEAD",
  ...Object.fromEntries(Object.entries(JDWP_STRUCTURAL_ERROR_CODES).map(([k, v]) => [Number(k), v.name])),
};

export const HOTSWAP_RESTART_RECOMMENDATION =
  "Standard JVM HotSwap only supports method-body edits. Call restart_service to apply structural/Spring Bean changes.";

/**
 * Build a secure loopback-only JDWP agentlib argument for a Java process.
 * Always binds to 127.0.0.1 because JDWP has no authentication.
 */
export function buildJdwpAgentArg(port: number): string {
  return `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${port}`;
}

/**
 * Convert a Java class name (e.g. "com.example.OrderService" or "com/example/OrderService")
 * into a JNI signature ("Lcom/example/OrderService;").
 */
export function toJniSignature(className: string): string {
  const trimmed = className.trim();
  if (trimmed.startsWith("L") && trimmed.endsWith(";")) return trimmed;
  return `L${trimmed.replace(/\./g, "/")};`;
}

export interface JdwpIdSizes {
  fieldIDSize: number;
  methodIDSize: number;
  objectIDSize: number;
  referenceTypeIDSize: number;
  frameIDSize: number;
}

export interface JdwpClassInfo {
  refTypeTag: number;
  typeId: Buffer;
  status: number;
}

interface PendingReply {
  resolve: (reply: { errorCode: number; data: Buffer }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function encodeJdwpString(str: string): Buffer {
  const utf8 = Buffer.from(str, "utf8");
  const out = Buffer.allocUnsafe(4 + utf8.length);
  out.writeUInt32BE(utf8.length, 0);
  utf8.copy(out, 4);
  return out;
}

export class JdwpClient {
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;
  private socket?: net.Socket;
  private recvBuf: Buffer = Buffer.alloc(0);
  private handshakeDone = false;
  private handshakeResolve?: () => void;
  private handshakeReject?: (err: Error) => void;
  private nextPacketId = 1;
  private pending = new Map<number, PendingReply>();
  private idSizes?: JdwpIdSizes;

  constructor(options: { host?: string; port: number; timeoutMs?: number }) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port;
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  public async connect(): Promise<JdwpIdSizes> {
    if (this.socket && this.handshakeDone && this.idSizes) {
      return this.idSizes;
    }

    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      this.socket = sock;
      this.recvBuf = Buffer.alloc(0);
      this.handshakeDone = false;

      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`JDWP handshake timed out on ${this.host}:${this.port} after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      timer.unref?.();

      this.handshakeResolve = () => {
        clearTimeout(timer);
        resolve();
      };
      this.handshakeReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };

      sock.once("connect", () => {
        sock.write(JDWP_HANDSHAKE);
      });

      sock.on("data", (chunk: Buffer) => {
        this.onData(chunk);
      });

      sock.on("error", (err: Error) => {
        clearTimeout(timer);
        if (!this.handshakeDone && this.handshakeReject) {
          const rej = this.handshakeReject;
          this.handshakeReject = undefined;
          this.handshakeResolve = undefined;
          rej(new Error(`JDWP connection failed on ${this.host}:${this.port}: ${err.message}`));
        }
        this.rejectAllPending(err);
      });

      sock.on("close", () => {
        clearTimeout(timer);
        if (!this.handshakeDone && this.handshakeReject) {
          const rej = this.handshakeReject;
          this.handshakeReject = undefined;
          this.handshakeResolve = undefined;
          rej(new Error(`JDWP connection closed before handshake completed on ${this.host}:${this.port}`));
        }
        this.rejectAllPending(new Error("JDWP socket closed"));
      });
    });

    this.idSizes = await this.fetchIdSizes();
    return this.idSizes;
  }

  public close(): void {
    this.rejectAllPending(new Error("JDWP client closed"));
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
      this.socket = undefined;
    }
    this.handshakeDone = false;
    this.idSizes = undefined;
  }

  private rejectAllPending(err: Error): void {
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private onData(chunk: Buffer): void {
    this.recvBuf = Buffer.concat([this.recvBuf, chunk]);

    if (!this.handshakeDone) {
      if (this.recvBuf.length < JDWP_HANDSHAKE.length) return;
      const head = this.recvBuf.subarray(0, JDWP_HANDSHAKE.length);
      this.recvBuf = this.recvBuf.subarray(JDWP_HANDSHAKE.length);
      if (!head.equals(JDWP_HANDSHAKE)) {
        const rej = this.handshakeReject;
        this.handshakeReject = undefined;
        this.handshakeResolve = undefined;
        this.socket?.destroy();
        rej?.(new Error(`Invalid JDWP handshake response: "${head.toString("ascii")}"`));
        return;
      }
      this.handshakeDone = true;
      const res = this.handshakeResolve;
      this.handshakeResolve = undefined;
      this.handshakeReject = undefined;
      res?.();
    }

    // Parse JDWP packets: 4-byte length (includes 11-byte header), 4-byte id, 1-byte flags, 2-byte errorCode/cmd
    while (this.recvBuf.length >= 11) {
      const length = this.recvBuf.readUInt32BE(0);
      if (length < 11) {
        this.rejectAllPending(new Error(`Corrupt JDWP packet length: ${length}`));
        this.socket?.destroy();
        return;
      }
      if (this.recvBuf.length < length) return;

      const packet = this.recvBuf.subarray(0, length);
      this.recvBuf = this.recvBuf.subarray(length);

      const id = packet.readUInt32BE(4);
      const flags = packet.readUInt8(8);
      if ((flags & JDWP_REPLY_FLAG) !== 0) {
        const errorCode = packet.readUInt16BE(9);
        const data = Buffer.from(packet.subarray(11));
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.resolve({ errorCode, data });
        }
      }
      // Ignore unsolicited JVM event command packets (flags === 0)
    }
  }

  private sendCommand(
    commandSet: number,
    command: number,
    data: Buffer = Buffer.alloc(0)
  ): Promise<{ errorCode: number; data: Buffer }> {
    if (!this.socket || !this.handshakeDone) {
      return Promise.reject(new Error("JDWP client is not connected"));
    }

    const id = this.nextPacketId++;
    const packet = Buffer.allocUnsafe(11 + data.length);
    packet.writeUInt32BE(11 + data.length, 0);
    packet.writeUInt32BE(id, 4);
    packet.writeUInt8(0, 8); // command packet
    packet.writeUInt8(commandSet, 9);
    packet.writeUInt8(command, 10);
    if (data.length > 0) data.copy(packet, 11);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JDWP command (${commandSet}.${command}) timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      this.socket!.write(packet, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  private async fetchIdSizes(): Promise<JdwpIdSizes> {
    const reply = await this.sendCommand(CMD_SET_VM, CMD_VM_ID_SIZES);
    if (reply.errorCode !== 0) {
      throw new Error(`JDWP VirtualMachine.IDSizes failed with error code ${reply.errorCode}`);
    }
    if (reply.data.length < 20) {
      throw new Error(`JDWP VirtualMachine.IDSizes returned truncated payload (${reply.data.length} bytes)`);
    }
    return {
      fieldIDSize: reply.data.readUInt32BE(0),
      methodIDSize: reply.data.readUInt32BE(4),
      objectIDSize: reply.data.readUInt32BE(8),
      referenceTypeIDSize: reply.data.readUInt32BE(12),
      frameIDSize: reply.data.readUInt32BE(16),
    };
  }

  public async classesBySignature(classNameOrSignature: string): Promise<JdwpClassInfo[]> {
    const sizes = this.idSizes ?? (await this.connect());
    const signature = toJniSignature(classNameOrSignature);
    const reply = await this.sendCommand(
      CMD_SET_VM,
      CMD_VM_CLASSES_BY_SIGNATURE,
      encodeJdwpString(signature)
    );
    if (reply.errorCode !== 0) {
      throw new Error(
        `JDWP ClassesBySignature(${signature}) failed with error code ${reply.errorCode} (${JDWP_ERROR_NAMES[reply.errorCode] ?? "UNKNOWN"})`
      );
    }

    const classes: JdwpClassInfo[] = [];
    if (reply.data.length < 4) return classes;
    const count = reply.data.readUInt32BE(0);
    let offset = 4;
    const refIdSize = sizes.referenceTypeIDSize;

    for (let i = 0; i < count; i++) {
      if (offset + 1 + refIdSize + 4 > reply.data.length) break;
      const refTypeTag = reply.data.readUInt8(offset);
      offset += 1;
      const typeId = Buffer.from(reply.data.subarray(offset, offset + refIdSize));
      offset += refIdSize;
      const status = reply.data.readUInt32BE(offset);
      offset += 4;
      classes.push({ refTypeTag, typeId, status });
    }
    return classes;
  }

  /**
   * Perform Standard JVM HotSwap via JDWP VirtualMachine.RedefineClasses.
   */
  public async redefineClasses(entries: JdwpRedefineClassInput[]): Promise<JdwpRedefineResult> {
    if (entries.length === 0) {
      return {
        ok: true,
        redefinedClasses: [],
        message: "No classes supplied for JDWP HotSwap.",
      };
    }

    await this.connect();

    const resolved: Array<{ className: string; typeId: Buffer; bytecode: Buffer }> = [];
    const skippedClasses: string[] = [];

    for (const entry of entries) {
      const matches = await this.classesBySignature(entry.className);
      if (matches.length === 0) {
        skippedClasses.push(entry.className);
        continue;
      }
      // Redefine all classloader instances of the matched class
      for (const match of matches) {
        resolved.push({
          className: entry.className,
          typeId: match.typeId,
          bytecode: entry.bytecode,
        });
      }
    }

    if (resolved.length === 0) {
      return {
        ok: false,
        redefinedClasses: [],
        skippedClasses,
        requiresRestart: false,
        message: `None of the target classes are currently loaded in the JVM: ${skippedClasses.join(", ")}. Trigger the code path first or call restart_service if this is a newly added class.`,
      };
    }

    // Build RedefineClasses payload: u32 count + [typeId (refIdSize) + u32 classfileLen + bytecode]*
    const parts: Buffer[] = [];
    const countBuf = Buffer.allocUnsafe(4);
    countBuf.writeUInt32BE(resolved.length, 0);
    parts.push(countBuf);

    for (const item of resolved) {
      parts.push(item.typeId);
      const lenBuf = Buffer.allocUnsafe(4);
      lenBuf.writeUInt32BE(item.bytecode.length, 0);
      parts.push(lenBuf);
      parts.push(item.bytecode);
    }

    const reply = await this.sendCommand(
      CMD_SET_VM,
      CMD_VM_REDEFINE_CLASSES,
      Buffer.concat(parts)
    );

    if (reply.errorCode === 0) {
      const uniqueNames = Array.from(new Set(resolved.map((r) => r.className)));
      return {
        ok: true,
        redefinedClasses: uniqueNames,
        skippedClasses: skippedClasses.length > 0 ? skippedClasses : undefined,
        message: `HotSwapped ${uniqueNames.length} class(es) via JDWP RedefineClasses: ${uniqueNames.join(", ")}.`,
      };
    }

    const structural = JDWP_STRUCTURAL_ERROR_CODES[reply.errorCode];
    const reasonName = structural?.name ?? JDWP_ERROR_NAMES[reply.errorCode] ?? `JDWP_ERROR_${reply.errorCode}`;

    if (structural) {
      return {
        ok: false,
        redefinedClasses: [],
        skippedClasses: skippedClasses.length > 0 ? skippedClasses : undefined,
        requiresRestart: true,
        reasonCode: reply.errorCode,
        reasonName,
        message: `JDWP RedefineClasses rejected (${reply.errorCode} ${reasonName}): ${structural.description}`,
        recommendation: HOTSWAP_RESTART_RECOMMENDATION,
      };
    }

    return {
      ok: false,
      redefinedClasses: [],
      skippedClasses: skippedClasses.length > 0 ? skippedClasses : undefined,
      requiresRestart: true,
      reasonCode: reply.errorCode,
      reasonName,
      message: `JDWP RedefineClasses failed with error code ${reply.errorCode} (${reasonName}).`,
      recommendation: HOTSWAP_RESTART_RECOMMENDATION,
    };
  }
}

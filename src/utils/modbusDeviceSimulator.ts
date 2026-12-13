import type { SimulatorSecurityProfile } from '../types/modbusSecurity';
import { computeModbusCrc16, verifyModbusCrc16 } from './serialProtocol';

/**
 * Stateful generic Modbus RTU 3-phase power monitor & relay simulator
 * supporting FC01/02/03/04 reads, FC05/06/15/16 writes, and selectable
 * Unprotected vs. Hardened (IEC 62443-4-2 SL-1) behavior.
 */
export class GenericModbusRelaySimulator {
  private slaveId: number;
  private coils = new Array<boolean>(48).fill(false); // Coils 0x0000..0x002F
  private faultCounter = 0;
  private lastFaultCode = 0; // 0 = No active fault
  private overvoltageSetpointRaw = 2530; // 253.0 V (scale 0.1)
  private tick = 0;
  private securityProfile: SimulatorSecurityProfile = 'unprotected';

  constructor(slaveId = 1) {
    this.slaveId = slaveId;
    this.resetHealthyState();
  }

  public setSecurityProfile(profile: SimulatorSecurityProfile): void {
    this.securityProfile = profile;
  }

  public getSecurityProfile(): SimulatorSecurityProfile {
    return this.securityProfile;
  }

  public resetHealthyState(): void {
    this.coils.fill(false);
    this.coils[1] = true; // 0x0001 Main Contactor closed
    this.coils[3] = true; // 0x0003 Digital Input 1 active
    this.coils[5] = true; // 0x0005 Watchdog OK
    this.faultCounter = 0;
    this.lastFaultCode = 0;
    this.overvoltageSetpointRaw = 2530;
  }

  private syncState(): void {
    const remoteTrip = this.coils[0x0020];
    const auxRelay = this.coils[0x0021];

    this.coils[0x0017] = remoteTrip; // Protection alarm bit 7: Bus Trip
    this.coils[1] = !remoteTrip; // Main Contactor
    this.coils[2] = auxRelay; // Aux Relay
    this.coils[3] = !remoteTrip; // DI 1

    let anyAlarm = false;
    for (let i = 0x0010; i < 0x0018; i++) {
      if (this.coils[i]) {
        anyAlarm = true;
        break;
      }
    }
    this.coils[0] = anyAlarm; // 0x0000 Fault Summary
  }

  private getRegisterWord(addr: number): number | null {
    this.tick++;
    const w1 = Math.sin(this.tick * 0.25);
    const w2 = Math.cos(this.tick * 0.19);
    const w3 = Math.sin(this.tick * 0.14 + 1.1);

    if (addr === 0x0000) return 101; // PM-3000 Power Monitor
    if (addr === 0x0001) return Math.round(23015 + w1 * 45);
    if (addr === 0x0002) return Math.round(22985 + w2 * 38);
    if (addr === 0x0003) return Math.round(23040 + w3 * 40);
    if (addr === 0x0004) return Math.round(1245 + w1 * 32);
    if (addr === 0x0005) return Math.round(1220 + w2 * 28);
    if (addr === 0x0006) return Math.round(1260 + w3 * 30);
    if (addr === 0x0007) return Math.round(5000 + Math.sin(this.tick * 0.2) * 3);
    if (addr === 0x0008) return this.lastFaultCode;
    if (addr === 0x0009) return this.faultCounter;

    if (addr === 0x0010) {
      let word = 0;
      for (let b = 0; b < 8; b++) {
        if (this.coils[0x0020 + b]) word |= 1 << b;
      }
      return word;
    }

    if (addr === 0x0011) return this.overvoltageSetpointRaw;

    return null;
  }

  private buildException(fc: number, code: number): number[] {
    const pdu = [this.slaveId, fc | 0x80, code];
    const [lo, hi] = computeModbusCrc16(pdu);
    return [...pdu, lo, hi];
  }

  public handleRequest(bytes: number[]): number[] | null {
    if (bytes.length < 8 || bytes.length > 256 || !verifyModbusCrc16(bytes)) return null;
    if (bytes[0] !== this.slaveId) return null;

    const fc = bytes[1];
    const startAddr = ((bytes[2] & 0xff) << 8) | (bytes[3] & 0xff);
    const param = ((bytes[4] & 0xff) << 8) | (bytes[5] & 0xff);

    if (fc === 0x01 || fc === 0x02) {
      const qty = param;
      if (qty < 1 || qty > 48 || startAddr + qty > 48) {
        return this.buildException(fc, 0x02);
      }
      const byteCount = Math.ceil(qty / 8);
      const data = new Array<number>(byteCount).fill(0);
      for (let i = 0; i < qty; i++) {
        if (this.coils[startAddr + i]) {
          data[Math.floor(i / 8)] |= 1 << (i % 8);
        }
      }
      const pdu = [this.slaveId, fc, byteCount, ...data];
      const [lo, hi] = computeModbusCrc16(pdu);
      return [...pdu, lo, hi];
    }

    if (fc === 0x03 || fc === 0x04) {
      const qty = param;
      if (qty < 1 || qty > 32) {
        return this.buildException(fc, 0x02);
      }
      const pdu = [this.slaveId, fc, qty * 2];
      for (let i = 0; i < qty; i++) {
        const word = this.getRegisterWord(startAddr + i);
        if (word === null) return this.buildException(fc, 0x02);
        pdu.push((word >> 8) & 0xff, word & 0xff);
      }
      const [lo, hi] = computeModbusCrc16(pdu);
      return [...pdu, lo, hi];
    }

    if (fc === 0x05) {
      if (startAddr < 0x0020 || startAddr > 0x002f) {
        return this.buildException(fc, 0x02);
      }
      if (param !== 0xff00 && param !== 0x0000) {
        return this.buildException(fc, 0x03);
      }
      if (this.securityProfile === 'hardened') {
        return this.buildException(fc, 0x04);
      }
      const nextVal = param === 0xff00;
      const prevTrip = this.coils[0x0020];
      this.coils[startAddr] = nextVal;
      if (startAddr === 0x0020 && !prevTrip && nextVal) {
        this.faultCounter = (this.faultCounter + 1) & 0xffff;
        this.lastFaultCode = 9; // Remote bus trip
      }
      if (startAddr === 0x0022 && nextVal) {
        this.faultCounter = 0;
        this.lastFaultCode = 0;
        this.coils[0x0022] = false;
      }
      this.syncState();
      return [...bytes];
    }

    if (fc === 0x06) {
      if (startAddr === 0x0010) {
        if (this.securityProfile === 'hardened') {
          return this.buildException(fc, 0x04);
        }
        const prevTrip = this.coils[0x0020];
        for (let b = 0; b < 8; b++) {
          this.coils[0x0020 + b] = Boolean((param >> b) & 1);
        }
        if (!prevTrip && this.coils[0x0020]) {
          this.faultCounter = (this.faultCounter + 1) & 0xffff;
          this.lastFaultCode = 9;
        }
        if (this.coils[0x0022]) {
          this.faultCounter = 0;
          this.lastFaultCode = 0;
          this.coils[0x0022] = false;
        }
        this.syncState();
        return [...bytes];
      }
      if (startAddr === 0x0011) {
        if (this.securityProfile === 'hardened') {
          if (param < 2000 || param > 2650) {
            return this.buildException(fc, 0x03);
          }
          return this.buildException(fc, 0x04);
        }
        this.overvoltageSetpointRaw = param & 0xffff;
        return [...bytes];
      }
      return this.buildException(fc, 0x02);
    }

    if (fc === 0x0f) {
      const qty = param;
      const byteCount = bytes[6] ?? 0;
      if (qty < 1 || byteCount !== Math.ceil(qty / 8) || bytes.length !== 9 + byteCount) {
        return this.buildException(fc, 0x03);
      }
      if (startAddr < 0x0020 || startAddr + qty > 0x0030) {
        return this.buildException(fc, 0x02);
      }
      if (this.securityProfile === 'hardened') {
        return this.buildException(fc, 0x04);
      }
      const prevTrip = this.coils[0x0020];
      for (let i = 0; i < qty; i++) {
        const byteVal = bytes[7 + Math.floor(i / 8)] ?? 0;
        this.coils[startAddr + i] = Boolean((byteVal >> (i % 8)) & 1);
      }
      if (!prevTrip && this.coils[0x0020]) {
        this.faultCounter = (this.faultCounter + 1) & 0xffff;
        this.lastFaultCode = 9;
      }
      this.syncState();
      const ack = [
        this.slaveId,
        0x0f,
        (startAddr >> 8) & 0xff,
        startAddr & 0xff,
        (qty >> 8) & 0xff,
        qty & 0xff,
      ];
      const [lo, hi] = computeModbusCrc16(ack);
      return [...ack, lo, hi];
    }

    if (fc === 0x10) {
      const qty = param;
      const byteCount = bytes[6] ?? 0;
      if (qty < 1 || byteCount !== qty * 2 || bytes.length !== 9 + byteCount) {
        return this.buildException(fc, 0x03);
      }
      if (qty !== 1) {
        return this.buildException(fc, 0x02);
      }
      const word = ((bytes[7] & 0xff) << 8) | (bytes[8] & 0xff);
      if (startAddr === 0x0010) {
        if (this.securityProfile === 'hardened') {
          return this.buildException(fc, 0x04);
        }
        for (let b = 0; b < 8; b++) {
          this.coils[0x0020 + b] = Boolean((word >> b) & 1);
        }
        this.syncState();
      } else if (startAddr === 0x0011) {
        if (this.securityProfile === 'hardened') {
          if (word < 2000 || word > 2650) {
            return this.buildException(fc, 0x03);
          }
          return this.buildException(fc, 0x04);
        }
        this.overvoltageSetpointRaw = word;
      } else {
        return this.buildException(fc, 0x02);
      }
      const ack = [
        this.slaveId,
        0x10,
        (startAddr >> 8) & 0xff,
        startAddr & 0xff,
        (qty >> 8) & 0xff,
        qty & 0xff,
      ];
      const [lo, hi] = computeModbusCrc16(ack);
      return [...ack, lo, hi];
    }

    return this.buildException(fc, 0x01);
  }
}

import fs from 'node:fs';
import path from 'node:path';
import type {
  OpenContractState,
  PendingSellRecord,
  StakeAuditEntry,
  StakeSettings,
  TradeRecord,
} from '../shared/types';

export interface PersistedRiskState {
  dailyKey: string;
  weeklyKey: string;
  dailyStartingBalance: number;
  weeklyStartingBalance: number;
  dailyPnl: number;
  weeklyPnl: number;
  consecutiveLosses: number;
  emergencyShutdown: boolean;
  shutdownReason: string | null;
  executionUncertain?: boolean;
  uncertaintyReason?: string | null;
}

export interface PersistedClosedRecord {
  contractId: string;
  settledBy: 'confirmed_sell' | 'deriv_settlement';
  profit: number;
  closedAt: number;
}

export interface PersistedEngineState {
  trades: TradeRecord[];
  openContract: OpenContractState | null;
  pendingSell: PendingSellRecord | null;
  usedClientOrderIds: string[];
  closedContractIds: string[];
  closedContractRecords?: PersistedClosedRecord[];
  riskState: PersistedRiskState | null;
  stakeSettings?: StakeSettings | null;
  stakeAuditLog?: StakeAuditEntry[];
  lastSavedAt: number;
}

function getDefaultState(): PersistedEngineState {
  return {
    trades: [],
    openContract: null,
    pendingSell: null,
    usedClientOrderIds: [],
    closedContractIds: [],
    closedContractRecords: [],
    riskState: null,
    stakeSettings: null,
    stakeAuditLog: [],
    lastSavedAt: Date.now(),
  };
}

export class EngineStore {
  private readonly filePath: string | null;
  private state: PersistedEngineState;

  constructor(dataDir?: string, filename = 'engine-state.json') {
    if (dataDir) {
      fs.mkdirSync(dataDir, { recursive: true });
      const resolved = path.resolve(dataDir, filename);
      if (!resolved.startsWith(path.resolve(dataDir) + path.sep)) {
        throw new Error('Invalid store file path');
      }
      this.filePath = resolved;
      this.state = this.loadFromDisk();
    } else {
      this.filePath = null;
      this.state = getDefaultState();
    }
  }

  private loadFromDisk(): PersistedEngineState {
    if (!this.filePath || !fs.existsSync(this.filePath)) {
      return getDefaultState();
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedEngineState>;
      return {
        trades: Array.isArray(parsed.trades) ? parsed.trades : [],
        openContract: parsed.openContract ?? null,
        pendingSell: parsed.pendingSell ?? null,
        usedClientOrderIds: Array.isArray(parsed.usedClientOrderIds)
          ? parsed.usedClientOrderIds
          : [],
        closedContractIds: Array.isArray(parsed.closedContractIds)
          ? parsed.closedContractIds
          : [],
        closedContractRecords: Array.isArray(parsed.closedContractRecords)
          ? parsed.closedContractRecords
          : [],
        riskState: parsed.riskState ?? null,
        stakeSettings: parsed.stakeSettings ?? null,
        stakeAuditLog: Array.isArray(parsed.stakeAuditLog) ? parsed.stakeAuditLog : [],
        lastSavedAt: typeof parsed.lastSavedAt === 'number' ? parsed.lastSavedAt : Date.now(),
      };
    } catch {
      try {
        fs.renameSync(this.filePath, `${this.filePath}.corrupt.${Date.now()}`);
      } catch {
        // Ignore rename failure
      }
      return getDefaultState();
    }
  }

  private saveToDisk(): void {
    this.state.lastSavedAt = Date.now();
    if (!this.filePath) return;
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  getState(): PersistedEngineState {
    return this.state;
  }

  hasClientOrderId(clientOrderId: string): boolean {
    return this.state.usedClientOrderIds.includes(clientOrderId);
  }

  reserveClientOrderId(clientOrderId: string): boolean {
    if (this.hasClientOrderId(clientOrderId)) {
      return false;
    }
    this.state.usedClientOrderIds.push(clientOrderId);
    if (this.state.usedClientOrderIds.length > 2000) {
      this.state.usedClientOrderIds.splice(0, this.state.usedClientOrderIds.length - 2000);
    }
    this.saveToDisk();
    return true;
  }

  hasClosedContractId(contractId: string): boolean {
    return this.state.closedContractIds.includes(contractId);
  }

  /** Atomically marks a contract ID closed so PnL is accounted exactly once. */
  markContractClosed(contractId: string): boolean {
    if (this.hasClosedContractId(contractId)) {
      return false;
    }
    this.state.closedContractIds.push(contractId);
    if (this.state.closedContractIds.length > 2000) {
      this.state.closedContractIds.splice(0, this.state.closedContractIds.length - 2000);
    }
    this.saveToDisk();
    return true;
  }

  setOpenContract(contract: OpenContractState | null): void {
    this.state.openContract = contract;
    this.saveToDisk();
  }

  getPendingSell(): PendingSellRecord | null {
    return this.state.pendingSell ?? null;
  }

  setPendingSell(record: PendingSellRecord | null): void {
    this.state.pendingSell = record;
    this.saveToDisk();
  }

  recordClosedContractMeta(meta: PersistedClosedRecord): void {
    if (!Array.isArray(this.state.closedContractRecords)) {
      this.state.closedContractRecords = [];
    }
    const existingIdx = this.state.closedContractRecords.findIndex(
      (r) => r.contractId === meta.contractId
    );
    if (existingIdx >= 0) {
      this.state.closedContractRecords[existingIdx] = meta;
    } else {
      this.state.closedContractRecords.push(meta);
    }
    if (this.state.closedContractRecords.length > 2000) {
      this.state.closedContractRecords.splice(0, this.state.closedContractRecords.length - 2000);
    }
    this.saveToDisk();
  }

  upsertTrade(trade: TradeRecord): void {
    const idx = this.state.trades.findIndex((t) => t.id === trade.id || t.contractId === trade.contractId);
    if (idx >= 0) {
      this.state.trades[idx] = trade;
    } else {
      this.state.trades.push(trade);
    }
    if (this.state.trades.length > 1000) {
      this.state.trades.splice(0, this.state.trades.length - 1000);
    }
    this.saveToDisk();
  }

  setRiskState(riskState: PersistedRiskState): void {
    this.state.riskState = riskState;
    this.saveToDisk();
  }

  getStakeSettings(): StakeSettings | null {
    return this.state.stakeSettings ?? null;
  }

  setStakeSettings(settings: StakeSettings): void {
    this.state.stakeSettings = { ...settings };
    this.saveToDisk();
  }

  getStakeAuditLog(limit = 50): StakeAuditEntry[] {
    const log = Array.isArray(this.state.stakeAuditLog) ? this.state.stakeAuditLog : [];
    return log.slice(-Math.max(1, Math.min(200, limit))).reverse();
  }

  appendStakeAudit(entry: StakeAuditEntry): void {
    if (!Array.isArray(this.state.stakeAuditLog)) {
      this.state.stakeAuditLog = [];
    }
    this.state.stakeAuditLog.push(entry);
    if (this.state.stakeAuditLog.length > 200) {
      this.state.stakeAuditLog.splice(0, this.state.stakeAuditLog.length - 200);
    }
    this.saveToDisk();
  }

  getTrades(limit = 100): TradeRecord[] {
    return this.state.trades.slice(-limit).reverse();
  }
}

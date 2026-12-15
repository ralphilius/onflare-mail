import { ControlPlane, type AdminLoginInput, type AdminLoginResult, type AdminPasswordChangeInput, type AdminPasswordChangeResult, type ControlPlaneValue } from "./control-plane-do";

type Rows<T> = {
  results: T[];
  success: true;
  meta: Record<string, unknown>;
};

class ControlPlaneStatement {
  constructor(
    private readonly stub: DurableObjectStub<ControlPlane>,
    private readonly sql: string,
    private readonly params: ControlPlaneValue[] = [],
  ) {}

  bind(...params: unknown[]): ControlPlaneStatement {
    const values = params.map((value) => value === undefined || value === null ? null : typeof value === "boolean" ? (value ? 1 : 0) : typeof value === "string" || typeof value === "number" ? value : String(value));
    return new ControlPlaneStatement(this.stub, this.sql, values);
  }

  async first<T = unknown>(): Promise<T | null> {
    const result = await this.stub.query(this.sql, this.params);
    return (result.results[0] ?? null) as T | null;
  }

  async all<T = unknown>(): Promise<Rows<T>> {
    const result = await this.stub.query(this.sql, this.params);
    return {
      results: result.results as T[],
      success: true,
      meta: { rows_written: result.rowsWritten },
    };
  }

  async run(): Promise<{ success: true; meta: Record<string, unknown> }> {
    const result = await this.stub.query(this.sql, this.params);
    return { success: true, meta: { rows_written: result.rowsWritten } };
  }
}

class ControlPlaneDatabase {
  constructor(private readonly stub: DurableObjectStub<ControlPlane>) {}

  prepare(sql: string): ControlPlaneStatement {
    return new ControlPlaneStatement(this.stub, sql);
  }

  loginAdmin(input: AdminLoginInput): Promise<AdminLoginResult> {
    return this.stub.loginAdmin(input);
  }

  changeAdminPassword(input: AdminPasswordChangeInput): Promise<AdminPasswordChangeResult> {
    return this.stub.changeAdminPassword(input);
  }

  getOrCreateDeploymentSecret(key: string): Promise<string> {
    return this.stub.getOrCreateDeploymentSecret(key);
  }
}

export function controlPlaneDb(env: Env): ControlPlaneDatabase {
  const stub = env.CONTROL_PLANE.get(env.CONTROL_PLANE.idFromName("default")) as DurableObjectStub<ControlPlane>;
  return new ControlPlaneDatabase(stub);
}

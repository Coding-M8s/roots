const SERVICE = "roots";

/** OS keychain via Bun.secrets, falling back to env. Values are never logged. */
export class SecretStore {
  async get(name: string): Promise<string | undefined> {
    try {
      const v = await Bun.secrets.get({ service: SERVICE, name });
      if (v) return v;
    } catch {
      // keychain unavailable (headless CI etc.): fall through to env
    }
    return process.env[name] || undefined;
  }
  async set(name: string, value: string): Promise<void> {
    await Bun.secrets.set({ service: SERVICE, name, value });
  }
  async delete(name: string): Promise<boolean> {
    return Bun.secrets.delete({ service: SERVICE, name });
  }
}

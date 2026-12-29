// Waits `delayMs` after a run has finished, so runs never overlap (backend.md).
export function startLoop(run: () => Promise<void>, delayMs: number): void {
  const tick = async () => {
    try {
      await run();
    } catch (error) {
      console.error(error);
    }
    setTimeout(tick, delayMs);
  };
  void tick();
}

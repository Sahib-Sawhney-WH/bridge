import "@testing-library/jest-dom/vitest";

// jsdom lacks ResizeObserver, which react-resizable-panels needs.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= ResizeObserverStub as unknown as typeof ResizeObserver;

import { describe, it, expect } from "vite-plus/test";
import { Flight, STEP } from "./flight";

describe("Skythread", () => {
  it("scores a crossing between steps once", () => {
    const flight = new Flight();
    flight.distance = 93.8;
    flight.y = flight.ring(0).y;
    expect(flight.step(false)).toBe("hit");
    expect(flight.step(false)).toBeUndefined();
    expect(flight.score).toBe(1);
  });

  it("caps the bonus at five and resets it on a miss", () => {
    const flight = new Flight();
    for (let i = 0; i < 8; i++) {
      const ring = flight.ring(i);
      flight.distance += ring.x - 0.2;
      flight.y = i === 6 ? 12 : ring.y;
      flight.step(false);
    }
    expect(flight.score).toBe(1 + 2 + 3 + 4 + 5 + 5 + 0 + 1);
    expect(flight.lives).toBe(2);
  });

  it("ends an unattended flight after three misses", () => {
    const flight = new Flight();
    for (let i = 0; i < 4 / STEP && flight.lives; i++) flight.step(false);
    expect(flight.lives).toBe(0);
    expect(flight.passed).toBe(3);
  });
});

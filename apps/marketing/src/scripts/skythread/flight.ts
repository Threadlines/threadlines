export const HEIGHT = 180;
export const STEP = 1 / 120;
export const RADIUS = 17;
const SPACING = 90;
const course = [99, 62, 45, 87, 126, 89, 107, 58, 92, 52, 75, 122, 88, 40, 79, 113];

export class Flight {
  distance = 0;
  y = 68;
  velocity = 0;
  speed = 80;
  score = 0;
  streak = 0;
  lives = 3;
  passed = 0;

  get points() {
    return Math.min(5, this.streak);
  }

  // Ring positions are relative to the plane so resizing never changes the course.
  ring(index: number) {
    return { x: 94 + index * SPACING - this.distance, y: course[index % course.length]! };
  }

  step(climbing: boolean) {
    this.speed = Math.min(146, 80 + this.distance * 0.021);
    const target = climbing ? -112 : 84;
    this.velocity += (target - this.velocity) * 9 * STEP;
    this.y += this.velocity * STEP;
    if (this.y < 10 || this.y > HEIGHT - 10) {
      this.y = Math.max(10, Math.min(HEIGHT - 10, this.y));
      this.velocity = 0;
    }
    this.distance += this.speed * STEP;
    const ring = this.ring(this.passed);
    if (ring.x > 0) return;
    this.passed++;
    if (Math.abs(ring.y - this.y) <= RADIUS) {
      this.streak++;
      this.score += this.points;
      return "hit";
    }
    this.streak = 0;
    this.lives--;
    return "miss";
  }
}

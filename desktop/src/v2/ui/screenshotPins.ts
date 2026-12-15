export type ScreenshotPin = { x: number; y: number; label: string };
export function pinAt(x: number, y: number, width: number, height: number): ScreenshotPin {
  return { x: Math.max(0, Math.min(1, x / width)), y: Math.max(0, Math.min(1, y / height)), label: "" };
}
export function pinLegend(name: string, pins: readonly ScreenshotPin[]) {
  return `Screenshot ${name}:\n${pins.map((pin, index) => `Pin ${index + 1}: ${pin.label.trim() || `at ${Math.round(pin.x * 100)}%, ${Math.round(pin.y * 100)}%`}`).join("\n")}`;
}
export function drawScreenshotPins(context: Pick<CanvasRenderingContext2D, "drawImage" | "font" | "textAlign" | "textBaseline" | "beginPath" | "arc" | "fillStyle" | "fill" | "strokeStyle" | "lineWidth" | "stroke" | "fillText">, image: HTMLImageElement, pins: readonly ScreenshotPin[]) {
  const { naturalWidth: width, naturalHeight: height } = image;
  context.drawImage(image, 0, 0, width, height);
  const radius = Math.max(14, Math.min(width, height) / 45);
  context.font = `bold ${Math.round(radius)}px sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  pins.forEach((pin, index) => {
    const x = Math.max(radius + 2, Math.min(width - radius - 2, pin.x * width));
    const y = Math.max(radius + 2, Math.min(height - radius - 2, pin.y * height));
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fillStyle = "#c92a2a";
    context.fill();
    context.strokeStyle = "#ffffff";
    context.lineWidth = 2;
    context.stroke();
    context.fillStyle = "#ffffff";
    context.fillText(String(index + 1), x, y);
  });
}

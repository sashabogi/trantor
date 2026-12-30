export type Size = { width: number; height: number };
export type Point = { x: number; y: number };
/** `scale` is screen points per picture point, so 1 is real size; null follows the window. */
export type View = { scale: number | null } & Point;
export const FITTED: View = { scale: null, x: 0, y: 0 };
export const MOST = 4;
/** A small picture is not blown up when it is only fitted. */
export function fitOf(picture: Size, stage: Size) {
  if (!picture.width || !picture.height || !stage.width || !stage.height) return 1;
  return Math.min(1, stage.width / picture.width, stage.height / picture.height);
}
const within = (value: number, room: number) => Math.max(-Math.max(0, room), Math.min(Math.max(0, room), value));
/** The picture may move only as far as it reaches past the stage. */
export function moveTo(view: View, to: Point, picture: Size, stage: Size): View {
  if (view.scale === null) return view;
  return { scale: view.scale, x: within(to.x, (picture.width * view.scale - stage.width) / 2), y: within(to.y, (picture.height * view.scale - stage.height) / 2) };
}
/** Zoom while the spot under `at` stays put; `at` is measured from the middle of the stage. */
export function zoomTo(view: View, wish: number, at: Point, picture: Size, stage: Size): View {
  const fit = fitOf(picture, stage), scale = Math.min(MOST, wish);
  if (scale <= fit) return FITTED;
  const grown = scale / (view.scale ?? fit);
  return moveTo({ scale, x: 0, y: 0 }, { x: at.x - (at.x - view.x) * grown, y: at.y - (at.y - view.y) * grown }, picture, stage);
}
/** A view two pictures of different size can share: how many times fitted, and how far as a part of the picture. */
export type SharedView = { times: number } & Point;
export const TOGETHER: SharedView = { times: 1, x: 0, y: 0 };
export function fromShared(shared: SharedView, picture: Size, stage: Size): View {
  if (shared.times <= 1) return FITTED;
  const scale = fitOf(picture, stage) * shared.times;
  return moveTo({ scale, x: 0, y: 0 }, { x: shared.x * picture.width * scale, y: shared.y * picture.height * scale }, picture, stage);
}
export function toShared(view: View, picture: Size, stage: Size): SharedView {
  if (view.scale === null || !picture.width || !picture.height) return TOGETHER;
  return { times: view.scale / fitOf(picture, stage), x: view.x / (picture.width * view.scale), y: view.y / (picture.height * view.scale) };
}

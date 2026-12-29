import { StyleSheet } from "react-native";

export const DOT_SIZE = 16;
export const LANE_TRAVEL = 240;
export const TRACK_LENGTH = 300;
export const GLIDER_WIDTH = 72;
export const BANNER_HEIGHT = 120;
const SLIM_ROW_HEIGHT = 44;

export const styles = StyleSheet.create({
  loops: { height: 96, gap: 8 },
  lane: {
    width: LANE_TRAVEL + DOT_SIZE,
    height: DOT_SIZE,
    borderRadius: DOT_SIZE / 2,
    backgroundColor: "#eef0f3",
  },
  dot: {
    width: DOT_SIZE,
    height: DOT_SIZE,
    borderRadius: DOT_SIZE / 2,
    backgroundColor: "#2563eb",
  },
  track: {
    width: TRACK_LENGTH,
    height: 56,
    borderRadius: 8,
    backgroundColor: "#eef0f3",
  },
  glider: {
    position: "absolute",
    top: 6,
    left: 0,
    width: GLIDER_WIDTH,
  },
  gliderButton: { paddingHorizontal: 0 },
  banner: {
    overflow: "hidden",
    justifyContent: "center",
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: "#fde68a",
  },
  slimRow: {
    height: SLIM_ROW_HEIGHT,
    paddingHorizontal: 16,
    justifyContent: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
    backgroundColor: "#fff",
  },
  remount: {
    flex: 1,
    justifyContent: "center",
  },
  carousel: {
    height: 140,
    overflow: "hidden",
    backgroundColor: "#eef0f3",
  },
  strip: {
    height: "100%",
    flexDirection: "row",
  },
  slide: {
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
  },
  liveRow: {
    height: SLIM_ROW_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
    backgroundColor: "#fff",
  },
  follow: {
    height: 36,
    paddingHorizontal: 12,
    justifyContent: "center",
    borderRadius: 8,
    backgroundColor: "#2563eb",
  },
  list: { flex: 1 },
  pulse: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: "#16a34a",
  },
  endMarker: {
    padding: 16,
    fontSize: 13,
    color: "#6b7280",
    textAlign: "center",
  },
  coverArea: { flex: 1 },
  cover: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: "rgba(255,255,255,0.9)",
  },
});

import { StyleSheet } from "react-native";

export const ROW_HEIGHT = 56;

export const lab = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#fff" },
  content: { padding: 12, gap: 8 },
  tabRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
  },
  tab: {
    paddingHorizontal: 10,
    height: 32,
    justifyContent: "center",
    borderRadius: 16,
    backgroundColor: "#eef0f3",
  },
  tabSelected: { backgroundColor: "#1f2937" },
  tabText: { fontSize: 13, fontWeight: "600", color: "#1f2937" },
  tabTextSelected: { color: "#fff" },
  heading: { fontSize: 15, fontWeight: "700" },
  hint: { fontSize: 12, color: "#6b7280" },
  status: { fontSize: 13, fontVariant: ["tabular-nums"] },
  button: {
    minHeight: 44,
    paddingHorizontal: 14,
    justifyContent: "center",
    alignItems: "center",
    borderRadius: 8,
    backgroundColor: "#2563eb",
  },
  buttonMuted: { backgroundColor: "#9ca3af" },
  buttonDanger: { backgroundColor: "#dc2626" },
  buttonText: { fontSize: 15, fontWeight: "600", color: "#fff" },
  input: {
    minHeight: 44,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: "#9ca3af",
    borderRadius: 8,
    fontSize: 16,
  },
  row: {
    height: ROW_HEIGHT,
    paddingHorizontal: 16,
    justifyContent: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
    backgroundColor: "#fff",
  },
  rowText: { fontSize: 16 },
  line: { flexDirection: "row", alignItems: "center", gap: 8 },
});

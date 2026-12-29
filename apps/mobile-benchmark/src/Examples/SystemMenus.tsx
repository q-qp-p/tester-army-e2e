import { type MenuAction, MenuView } from "@react-native-menu/menu";
import { useState } from "react";
import {
  ActionSheetIOS,
  Alert,
  Modal,
  Platform,
  Pressable,
  Share,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { lab } from "./labStyles";

const CASES = ["menu", "alerts", "share", "sheet"] as const;
type Case = (typeof CASES)[number];

const SHEET_OPTIONS = ["cancel", "duplicate", "delete"] as const;

export default function SystemMenus() {
  const [active, setActive] = useState<Case>("menu");

  return (
    <View style={lab.screen}>
      <View testID="case-tabs" accessibilityRole="tablist" style={lab.tabRow}>
        {CASES.map((name) => (
          <Pressable
            key={name}
            testID={`tab-${name}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: active === name }}
            style={[lab.tab, active === name && lab.tabSelected]}
            onPress={() => setActive(name)}
          >
            <Text style={[lab.tabText, active === name && lab.tabTextSelected]}>{name}</Text>
          </Pressable>
        ))}
      </View>
      {active === "menu" && <MenuCase />}
      {active === "alerts" && <AlertsCase />}
      {active === "share" && <ShareCase />}
      {active === "sheet" && <SheetCase />}
    </View>
  );
}

function Status({ id, value }: { id: string; value: string | number }) {
  return (
    <Text testID={id} style={lab.status}>
      {id}: {value}
    </Text>
  );
}

function LabButton({ id, label, onPress }: { id: string; label: string; onPress: () => void }) {
  return (
    <TouchableOpacity testID={id} accessibilityRole="button" style={lab.button} onPress={onPress}>
      <Text style={lab.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
}

function MenuCase() {
  const [choice, setChoice] = useState("none");
  const [source, setSource] = useState("none");
  const [choices, setChoices] = useState(0);
  const [disabledChoices, setDisabledChoices] = useState(0);
  const [opens, setOpens] = useState(0);
  const [pinned, setPinned] = useState(true);

  const actions: MenuAction[] = [
    { id: "rename", title: "Rename" },
    { id: "pin", title: "Pinned", state: pinned ? "on" : "off" },
    { id: "archive", title: "Archive", attributes: { disabled: true } },
    {
      id: "move",
      title: "Move to",
      subactions: [
        { id: "move-inbox", title: "Inbox" },
        { id: "move-trash", title: "Trash" },
      ],
    },
    { id: "delete", title: "Delete", attributes: { destructive: true } },
  ];

  const choose = (from: string, id: string) => {
    setChoice(id);
    setSource(from);
    setChoices((count) => count + 1);
    if (id === "pin") setPinned((now) => !now);
    if (id === "archive") setDisabledChoices((count) => count + 1);
  };

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        The same five actions open from a press on one button and a long press on the other.
      </Text>
      <Status id="menu-choice" value={choice} />
      <Status id="menu-source" value={source} />
      <Status id="menu-choices" value={choices} />
      <Status id="menu-opens" value={opens} />
      <Status id="pinned" value={pinned ? "yes" : "no"} />
      <Status id="disabled-choices" value={disabledChoices} />
      <MenuView
        testID="press-menu"
        title="Item"
        actions={actions}
        onOpenMenu={() => setOpens((count) => count + 1)}
        onPressAction={({ nativeEvent }) => choose("press", nativeEvent.event)}
      >
        <View style={lab.button}>
          <Text style={lab.buttonText}>Open menu</Text>
        </View>
      </MenuView>
      <MenuView
        testID="hold-menu"
        title="Item"
        shouldOpenOnLongPress
        actions={actions}
        onOpenMenu={() => setOpens((count) => count + 1)}
        onPressAction={({ nativeEvent }) => choose("hold", nativeEvent.event)}
      >
        <View style={[lab.button, lab.buttonMuted]}>
          <Text style={lab.buttonText}>Hold for menu</Text>
        </View>
      </MenuView>
    </View>
  );
}

function AlertsCase() {
  const [alertChoice, setAlertChoice] = useState("none");
  const [alertChoices, setAlertChoices] = useState(0);
  const [promptValue, setPromptValue] = useState("none");
  const [sheetChoice, setSheetChoice] = useState("none");

  const answer = (value: string) => {
    setAlertChoice(value);
    setAlertChoices((count) => count + 1);
  };

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>Dialogs the system draws over the app, each reporting what was chosen.</Text>
      <Status id="alert-choice" value={alertChoice} />
      <Status id="alert-choices" value={alertChoices} />
      <LabButton
        id="open-alert"
        label="Open alert"
        onPress={() =>
          Alert.alert(
            "Save changes?",
            "The draft has three ways out.",
            [
              { text: "Later", onPress: () => answer("later") },
              { text: "Discard", style: "destructive", onPress: () => answer("discard") },
              { text: "Save", onPress: () => answer("save") },
            ],
            { cancelable: true, onDismiss: () => answer("dismissed") },
          )
        }
      />
      {Platform.OS === "ios" && (
        <>
          <Status id="prompt-value" value={promptValue} />
          <LabButton
            id="open-prompt"
            label="Open prompt"
            onPress={() =>
              Alert.prompt(
                "Rename item",
                "Type the new name.",
                [
                  { text: "Cancel", style: "cancel", onPress: () => setPromptValue("cancelled") },
                  { text: "Rename", onPress: (text?: string) => setPromptValue(text ?? "") },
                ],
                "plain-text",
              )
            }
          />
          <Status id="sheet-choice" value={sheetChoice} />
          <LabButton
            id="open-action-sheet"
            label="Open action sheet"
            onPress={() =>
              ActionSheetIOS.showActionSheetWithOptions(
                {
                  title: "Item actions",
                  options: ["Cancel", "Duplicate", "Delete"],
                  cancelButtonIndex: 0,
                  destructiveButtonIndex: 2,
                },
                (index) => setSheetChoice(SHEET_OPTIONS[index] ?? "none"),
              )
            }
          />
        </>
      )}
    </View>
  );
}

function ShareCase() {
  const [result, setResult] = useState("none");
  const [returns, setReturns] = useState(0);
  const [presses, setPresses] = useState(0);

  const share = async () => {
    const outcome = await Share.share({ message: "Benchmark share text" }).then(
      ({ action }) => (action === Share.dismissedAction ? "dismissed" : "shared"),
      () => "failed",
    );
    setResult(outcome);
    setReturns((count) => count + 1);
  };

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>The system share sheet opens over the app. Close it and the app goes on.</Text>
      <Status id="share-result" value={result} />
      <Status id="share-returns" value={returns} />
      <Status id="after-share-presses" value={presses} />
      <LabButton id="open-share" label="Share text" onPress={() => void share()} />
      <TouchableOpacity
        testID="after-share"
        accessibilityRole="button"
        style={[lab.button, lab.buttonMuted]}
        onPress={() => setPresses((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Count a press</Text>
      </TouchableOpacity>
    </View>
  );
}

function SheetCase() {
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(false);
  const [closedBy, setClosedBy] = useState("none");
  const [closes, setCloses] = useState(0);
  const [underPresses, setUnderPresses] = useState(0);

  const close = (by: string) => {
    setOpen(false);
    setShown(false);
    setClosedBy(by);
    setCloses((count) => count + 1);
  };

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>A page sheet closes by its button, a swipe down, or the system back action.</Text>
      <Status id="page-sheet" value={open ? "open" : "closed"} />
      <Status id="page-sheet-closed-by" value={closedBy} />
      <Status id="page-sheet-closes" value={closes} />
      <Status id="under-sheet-presses" value={underPresses} />
      <LabButton id="open-page-sheet" label="Open page sheet" onPress={() => setOpen(true)} />
      <TouchableOpacity
        testID="under-sheet"
        accessibilityRole="button"
        style={[lab.button, lab.buttonMuted]}
        onPress={() => setUnderPresses((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Under the sheet</Text>
      </TouchableOpacity>
      <Modal
        visible={open}
        animationType="slide"
        presentationStyle="pageSheet"
        onShow={() => setShown(true)}
        onRequestClose={() => close(Platform.OS === "ios" ? "swipe" : "back")}
      >
        <View style={[lab.screen, lab.content, styles.sheet, { paddingTop: insets.top + 24 }]}>
          <Text testID="page-sheet-title" style={lab.heading}>
            Page sheet
          </Text>
          <Status id="page-sheet-shown" value={shown ? "yes" : "no"} />
          <Status id="sheet-under-presses" value={underPresses} />
          <LabButton id="close-page-sheet" label="Close page sheet" onPress={() => close("button")} />
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    backgroundColor: "#fff",
  },
});

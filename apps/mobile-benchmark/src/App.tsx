import { type LinkingOptions, NavigationContainer, useNavigation } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { examples } from "./examples";

const visibleExamples = examples.filter((example) =>
  example.platform ? example.platform === Platform.OS : true,
);

function ExampleList() {
  const navigation = useNavigation();
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic">
      <View style={styles.exampleGrid}>
        {visibleExamples.map((example) => (
          <TouchableOpacity
            key={example.name}
            testID={example.name}
            accessibilityLabel={`${example.name}. ${example.description}`}
            style={styles.exampleTouchable}
            onPress={() => {
              // @ts-expect-error dynamic route names from the examples registry
              navigation.navigate(example.name);
            }}
          >
            <Text style={styles.exampleName} numberOfLines={2}>
              {example.name}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
    </ScrollView>
  );
}

const Stack = createNativeStackNavigator();

const linking: LinkingOptions<Record<string, undefined>> = {
  prefixes: ["e2e-benchmark://"],
  config: {
    initialRouteName: "Benchmark Examples",
    screens: Object.fromEntries(
      visibleExamples.map((example) => [example.name, example.name.toLowerCase().replace(/\s+/g, "-")]),
    ),
  },
};

export default function App() {
  return (
    <GestureHandlerRootView style={styles.root}>
    <SafeAreaProvider>
      <NavigationContainer linking={linking}>
        <Stack.Navigator initialRouteName="Benchmark Examples">
          <Stack.Screen name="Benchmark Examples" component={ExampleList} />
          {visibleExamples.map((example) => (
            <Stack.Screen
              key={example.name}
              name={example.name}
              component={example.component}
              options={example.screenOptions}
            />
          ))}
        </Stack.Navigator>
      </NavigationContainer>
    </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  exampleGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
  },
  exampleTouchable: {
    width: "50%",
    height: 44,
    justifyContent: "center",
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
  },
  exampleName: {
    fontSize: 13,
    fontWeight: "600",
  },
});

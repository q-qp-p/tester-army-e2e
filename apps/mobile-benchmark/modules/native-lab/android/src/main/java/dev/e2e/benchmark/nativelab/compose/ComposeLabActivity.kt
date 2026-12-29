package dev.e2e.benchmark.nativelab.compose

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.lifecycle.ViewModel
import dev.e2e.benchmark.nativelab.NativeScreenResult
import dev.e2e.benchmark.nativelab.R

internal enum class LabCase(val tag: String, val title: String, val summary: String) {
  Form("form", "Form", "Text fields, toggles, a slider, and an exposed dropdown"),
  Dialogs("dialogs", "Dialogs", "Alerts, pickers, a bottom sheet, menus, and a snackbar"),
  List("list", "List", "500 lazy rows with sticky headers, swipe to dismiss, and pull to refresh"),
  Pager("pager", "Pager", "Scrollable tabs over a pager, with a navigation bar"),
  Semantics("semantics", "Semantics", "Merged, cleared, and custom semantics"),
  Motion("motion", "Motion", "Still controls beside endless animations, and a button that never stops moving"),
}

internal class ComposeLabViewModel : ViewModel() {
  var savedValues by mutableStateOf<Map<String, String>>(emptyMap())
    private set

  fun save(values: Map<String, String>) {
    savedValues = values
  }
}

class ComposeLabActivity : ComponentActivity() {
  private val viewModel: ComposeLabViewModel by viewModels()

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    setContent {
      MaterialTheme(colorScheme = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
        ComposeLab(
          onSave = viewModel::save,
          onDone = { NativeScreenResult.finish(this, "done", viewModel.savedValues) },
          onCancel = { NativeScreenResult.finish(this, "cancel", emptyMap()) },
        )
      }
    }
  }
}

@Composable
private fun ComposeLab(onSave: (Map<String, String>) -> Unit, onDone: () -> Unit, onCancel: () -> Unit) {
  var current by rememberSaveable { mutableStateOf<LabCase?>(null) }
  val onBack = { current = null }

  BackHandler(enabled = current != null, onBack = onBack)

  when (current) {
    null -> CaseList(onOpen = { current = it }, onDone = onDone, onCancel = onCancel)
    LabCase.Form -> FormCase(onSave = onSave, onDone = onDone, onBack = onBack)
    LabCase.Dialogs -> DialogsCase(onDone = onDone, onBack = onBack)
    LabCase.List -> ListCase(onDone = onDone, onBack = onBack)
    LabCase.Pager -> PagerCase(onDone = onDone, onBack = onBack)
    LabCase.Semantics -> SemanticsCase(onDone = onDone, onBack = onBack)
    LabCase.Motion -> MotionCase(onDone = onDone, onBack = onBack)
  }
}

@Composable
private fun CaseList(onOpen: (LabCase) -> Unit, onDone: () -> Unit, onCancel: () -> Unit) {
  LabScaffold(
    title = "Compose Lab",
    onDone = onDone,
    navigationIcon = {
      IconButton(onClick = onCancel, modifier = Modifier.testTag("native-cancel")) {
        Icon(painterResource(R.drawable.native_lab_ic_close), contentDescription = "Cancel")
      }
    },
  ) {
    LazyColumn(modifier = Modifier.testTag("cases")) {
      items(LabCase.entries, key = { it.tag }) { case ->
        ListItem(
          headlineContent = { Text(case.title) },
          supportingContent = { Text(case.summary) },
          modifier = Modifier
            .clickable { onOpen(case) }
            .testTag("case-${case.tag}"),
        )
        HorizontalDivider()
      }
    }
  }
}

@file:OptIn(ExperimentalMaterial3Api::class)

package dev.e2e.benchmark.nativelab.compose

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.TimePickerDialog
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import dev.e2e.benchmark.nativelab.R
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone
import kotlinx.coroutines.launch

private val Utc = TimeZone.getTimeZone("UTC")
private val InitialDateMillis = Calendar.getInstance(Utc).apply {
  clear()
  set(2026, Calendar.JANUARY, 15)
}.timeInMillis
private val SheetOptions = (1..30).map { "Option $it" }

private fun formatDate(millis: Long): String =
  SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { timeZone = Utc }.format(millis)

@Composable
internal fun DialogsCase(onDone: () -> Unit, onBack: () -> Unit) {
  var alertOpen by rememberSaveable { mutableStateOf(false) }
  var alertResult by rememberSaveable { mutableStateOf("none") }
  var dateOpen by rememberSaveable { mutableStateOf(false) }
  var date by rememberSaveable { mutableStateOf(formatDate(InitialDateMillis)) }
  var timeOpen by rememberSaveable { mutableStateOf(false) }
  var time by rememberSaveable { mutableStateOf("09:30") }
  var sheetOpen by rememberSaveable { mutableStateOf(false) }
  var sheetResult by rememberSaveable { mutableStateOf("none") }
  var sheetDismissals by rememberSaveable { mutableIntStateOf(0) }
  var menuOpen by rememberSaveable { mutableStateOf(false) }
  var menuResult by rememberSaveable { mutableStateOf("none") }
  var snackbarResult by rememberSaveable { mutableStateOf("none") }
  var behindPresses by rememberSaveable { mutableIntStateOf(0) }
  val snackbarHostState = remember { SnackbarHostState() }
  val scope = rememberCoroutineScope()

  LabScaffold(
    title = "Dialogs",
    onDone = onDone,
    navigationIcon = { UpButton(onBack) },
    actions = {
      Box {
        IconButton(onClick = { menuOpen = true }, modifier = Modifier.testTag("overflow-button")) {
          Icon(painterResource(R.drawable.native_lab_ic_more_vert), contentDescription = "More options")
        }
        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
          listOf("Refresh", "Settings").forEach { item ->
            DropdownMenuItem(
              text = { Text(item) },
              onClick = {
                menuResult = item.lowercase()
                menuOpen = false
              },
            )
          }
        }
      }
    },
    snackbarHost = { SnackbarHost(snackbarHostState) },
  ) {
    StatusBlock {
      StatusLine("alert-result", alertResult)
      StatusLine("date", date)
      StatusLine("time", time)
      StatusLine("sheet-result", sheetResult)
      StatusLine("sheet-dismissals", sheetDismissals.toString())
      StatusLine("menu-result", menuResult)
      StatusLine("snackbar-result", snackbarResult)
      StatusLine("behind-presses", behindPresses.toString())
    }
    Column(
      modifier = Modifier
        .verticalScroll(rememberScrollState())
        .padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      OutlinedButton(onClick = { behindPresses += 1 }, modifier = Modifier.testTag("behind-button")) {
        Text("Behind")
      }
      Button(onClick = { alertOpen = true }, modifier = Modifier.testTag("open-alert")) { Text("Open alert") }
      Button(onClick = { dateOpen = true }, modifier = Modifier.testTag("open-date")) { Text("Pick date") }
      Button(onClick = { timeOpen = true }, modifier = Modifier.testTag("open-time")) { Text("Pick time") }
      Button(onClick = { sheetOpen = true }, modifier = Modifier.testTag("open-sheet")) { Text("Open sheet") }
      Button(
        onClick = {
          scope.launch {
            val result = snackbarHostState.showSnackbar(
              message = "Message archived",
              actionLabel = "Undo",
              withDismissAction = true,
              duration = SnackbarDuration.Indefinite,
            )
            snackbarResult = if (result == SnackbarResult.ActionPerformed) "undo" else "dismissed"
          }
        },
        modifier = Modifier.testTag("show-snackbar"),
      ) {
        Text("Show snackbar")
      }
    }
  }

  if (alertOpen) {
    AlertDialog(
      onDismissRequest = {
        alertResult = "dismissed"
        alertOpen = false
      },
      title = { Text("Discard draft?") },
      text = { Text("Your changes will be lost.") },
      confirmButton = {
        TextButton(
          onClick = {
            alertResult = "discard"
            alertOpen = false
          },
        ) {
          Text("Discard")
        }
      },
      dismissButton = {
        TextButton(
          onClick = {
            alertResult = "keep"
            alertOpen = false
          },
        ) {
          Text("Keep editing")
        }
      },
    )
  }

  if (dateOpen) {
    val state = rememberDatePickerState(initialSelectedDateMillis = InitialDateMillis)
    DatePickerDialog(
      onDismissRequest = { dateOpen = false },
      confirmButton = {
        TextButton(
          onClick = {
            state.selectedDateMillis?.let { date = formatDate(it) }
            dateOpen = false
          },
        ) {
          Text("OK")
        }
      },
      dismissButton = { TextButton(onClick = { dateOpen = false }) { Text("Cancel") } },
    ) {
      DatePicker(state = state)
    }
  }

  if (timeOpen) {
    val state = rememberTimePickerState(initialHour = 9, initialMinute = 30, is24Hour = true)
    TimePickerDialog(
      onDismissRequest = { timeOpen = false },
      confirmButton = {
        TextButton(
          onClick = {
            time = String.format(Locale.US, "%02d:%02d", state.hour, state.minute)
            timeOpen = false
          },
        ) {
          Text("OK")
        }
      },
      dismissButton = { TextButton(onClick = { timeOpen = false }) { Text("Cancel") } },
      title = { Text("Select time") },
    ) {
      TimePicker(state = state)
    }
  }

  if (sheetOpen) {
    val sheetState = rememberModalBottomSheetState()
    ModalBottomSheet(
      onDismissRequest = {
        sheetDismissals += 1
        sheetOpen = false
      },
      sheetState = sheetState,
    ) {
      LazyColumn {
        items(SheetOptions, key = { it }) { option ->
          ListItem(
            headlineContent = { Text(option) },
            modifier = Modifier.clickable {
              sheetResult = option
              scope.launch { sheetState.hide() }.invokeOnCompletion {
                if (!sheetState.isVisible) sheetOpen = false
              }
            },
          )
        }
      }
    }
  }
}

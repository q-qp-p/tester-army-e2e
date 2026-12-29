@file:OptIn(ExperimentalMaterial3Api::class)

package dev.e2e.benchmark.nativelab.compose

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuAnchorType
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import dev.e2e.benchmark.nativelab.R
import kotlin.math.roundToInt

private val Plans = listOf("Free", "Pro", "Team")
private val Countries = listOf("Poland", "Germany", "France", "Spain", "Japan")

@Composable
internal fun FormCase(onSave: (Map<String, String>) -> Unit, onDone: () -> Unit, onBack: () -> Unit) {
  var name by rememberSaveable { mutableStateOf("") }
  var password by rememberSaveable { mutableStateOf("") }
  var passwordShown by rememberSaveable { mutableStateOf(false) }
  var terms by rememberSaveable { mutableStateOf(false) }
  var notifications by rememberSaveable { mutableStateOf(false) }
  var plan by rememberSaveable { mutableStateOf(Plans.first()) }
  var volume by rememberSaveable { mutableFloatStateOf(30f) }
  var country by rememberSaveable { mutableStateOf(Countries.first()) }
  var countryExpanded by rememberSaveable { mutableStateOf(false) }
  var saves by rememberSaveable { mutableIntStateOf(0) }

  LabScaffold(title = "Form", onDone = onDone, navigationIcon = { UpButton(onBack) }) {
    StatusBlock {
      StatusLine("saves", saves.toString())
      StatusLine("password-shown", if (passwordShown) "yes" else "no")
      StatusLine("terms", if (terms) "yes" else "no")
      StatusLine("notifications", if (notifications) "on" else "off")
      StatusLine("plan", plan)
      StatusLine("volume", volume.roundToInt().toString())
      StatusLine("country", country)
    }
    Column(
      modifier = Modifier
        .verticalScroll(rememberScrollState())
        .padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      OutlinedTextField(
        value = name,
        onValueChange = { name = it },
        label = { Text("Name") },
        singleLine = true,
        modifier = Modifier
          .fillMaxWidth()
          .testTag("name-field"),
      )
      OutlinedTextField(
        value = password,
        onValueChange = { password = it },
        label = { Text("Password") },
        singleLine = true,
        visualTransformation = if (passwordShown) VisualTransformation.None else PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        trailingIcon = {
          IconButton(onClick = { passwordShown = !passwordShown }, modifier = Modifier.testTag("toggle-password")) {
            Icon(
              painterResource(if (passwordShown) R.drawable.native_lab_ic_visibility_off else R.drawable.native_lab_ic_visibility),
              contentDescription = if (passwordShown) "Hide password" else "Show password",
            )
          }
        },
        modifier = Modifier
          .fillMaxWidth()
          .testTag("password-field"),
      )
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
          .fillMaxWidth()
          .heightIn(min = 56.dp)
          .toggleable(value = terms, role = Role.Checkbox, onValueChange = { terms = it })
          .testTag("terms-row"),
      ) {
        Checkbox(checked = terms, onCheckedChange = null)
        Text("Accept terms")
      }
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
        modifier = Modifier.fillMaxWidth(),
      ) {
        Text("Notifications")
        Switch(
          checked = notifications,
          onCheckedChange = { notifications = it },
          modifier = Modifier.testTag("notifications-switch"),
        )
      }
      Column(modifier = Modifier.selectableGroup()) {
        Plans.forEach { option ->
          Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier
              .fillMaxWidth()
              .heightIn(min = 48.dp)
              .selectable(selected = plan == option, role = Role.RadioButton, onClick = { plan = option })
              .testTag("plan-${option.lowercase()}"),
          ) {
            RadioButton(selected = plan == option, onClick = null)
            Text(option)
          }
        }
      }
      Slider(
        value = volume,
        onValueChange = { volume = it },
        valueRange = 0f..100f,
        steps = 9,
        modifier = Modifier.testTag("volume-slider"),
      )
      ExposedDropdownMenuBox(expanded = countryExpanded, onExpandedChange = { countryExpanded = it }) {
        OutlinedTextField(
          value = country,
          onValueChange = {},
          readOnly = true,
          label = { Text("Country") },
          trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = countryExpanded) },
          modifier = Modifier
            .menuAnchor(ExposedDropdownMenuAnchorType.PrimaryNotEditable)
            .fillMaxWidth()
            .testTag("country-field"),
        )
        ExposedDropdownMenu(expanded = countryExpanded, onDismissRequest = { countryExpanded = false }) {
          Countries.forEach { option ->
            DropdownMenuItem(
              text = { Text(option) },
              onClick = {
                country = option
                countryExpanded = false
              },
              modifier = Modifier.testTag("country-${option.lowercase()}"),
            )
          }
        }
      }
      Button(
        onClick = {
          saves += 1
          onSave(
            mapOf(
              "name" to name,
              "password-length" to password.length.toString(),
              "terms" to if (terms) "yes" else "no",
              "notifications" to if (notifications) "on" else "off",
              "plan" to plan,
              "volume" to volume.roundToInt().toString(),
              "country" to country,
            ),
          )
        },
        enabled = name.isNotBlank(),
        modifier = Modifier.testTag("save-button"),
      ) {
        Text("Save")
      }
    }
  }
}

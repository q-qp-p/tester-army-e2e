// The desktop testbed's sign-in form for Windows: Windows Forms controls whose
// Name is their UI Automation id and whose AccessibleName names them, the
// counterpart of app/macos/main.swift. Sign in writes what it read into the
// status line, so a test can check every control reached the app.
// "Controls..." opens a second window with one control per engine capability
// the form does not reach (a scrolling list, a key handler, a context menu, a
// slider, a disabled button), each writing what happened into that window's
// status line. "Confirm..." opens a dialog over the form and disables the form
// until it closes, as a modal dialog does.
//
// Written in C# 5, the language of the compiler every Windows ships with
// .NET Framework 4 (scripts/build-windows.ps1), so building it needs no SDK.

using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

static class Program
{
    [DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [STAThread]
    static void Main()
    {
        // Per-monitor aware, as current apps are: Windows draws the form at the screen's own scale instead of stretching a bitmap of it.
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SignInForm());
    }
}

/// <summary>A window that does not take the foreground when it shows: the engine launches the app in the background unless the run is headed or allows physical input, and the suites drive it there.</summary>
class QuietForm : Form
{
    protected override bool ShowWithoutActivation { get { return true; } }

    protected static FlowLayoutPanel Column()
    {
        FlowLayoutPanel stack = new FlowLayoutPanel();
        stack.FlowDirection = FlowDirection.TopDown;
        stack.WrapContents = false;
        stack.Dock = DockStyle.Fill;
        stack.AutoScroll = false;
        stack.Padding = new Padding(16);
        return stack;
    }
}

class SignInForm : QuietForm
{
    readonly TextBox username = new TextBox();
    readonly TextBox password = new TextBox();
    readonly CheckBox remember = new CheckBox();
    readonly ComboBox plan = new ComboBox();
    readonly Label status = new Label();
    ControlsForm controls;

    public SignInForm()
    {
        Text = "Sign In";
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(420, 340);
        StartPosition = FormStartPosition.Manual;
        Location = new Point(200, 200);

        Label heading = new Label();
        heading.Text = "Sign in to the testbed";
        heading.Font = new Font(Font, FontStyle.Bold);
        heading.AutoSize = true;
        username.Name = "username";
        username.AccessibleName = "Username";
        username.Width = 260;
        password.Name = "password";
        password.AccessibleName = "Password";
        password.UseSystemPasswordChar = true;
        password.Width = 260;
        remember.Name = "remember";
        remember.Text = "Remember me";
        remember.AutoSize = true;
        plan.Name = "plan";
        plan.AccessibleName = "Plan";
        plan.DropDownStyle = ComboBoxStyle.DropDownList;
        plan.Items.AddRange(new object[] { "Free", "Pro", "Team", "Enterprise" });
        plan.SelectedItem = "Pro";
        Button signIn = new Button();
        signIn.Name = "sign-in";
        signIn.Text = "Sign in";
        signIn.AutoSize = true;
        signIn.Click += delegate { SignIn(); };
        status.Name = "status";
        status.Text = "Not signed in";
        status.Width = 380;
        Button more = new Button();
        more.Name = "open-controls";
        more.Text = "Controls…";
        more.AutoSize = true;
        more.Click += delegate { OpenControls(); };
        Button confirm = new Button();
        confirm.Name = "open-confirm";
        confirm.Text = "Confirm…";
        confirm.AutoSize = true;
        confirm.Click += delegate { OpenConfirm(); };

        FlowLayoutPanel stack = Column();
        stack.Controls.AddRange(new Control[] { heading, username, password, remember, plan, signIn, status, more, confirm });
        Controls.Add(stack);
    }

    void SignIn()
    {
        if (password.Text.Length == 0)
        {
            status.Text = "Password is required";
            return;
        }
        // The password's length, never the password: a test proves the secret reached the field without the app showing it.
        string remembered = remember.Checked ? ", remembered" : "";
        status.Text = string.Format("Signed in as {0} on {1}{2} (password: {3} characters)", username.Text, plan.SelectedItem, remembered, password.Text.Length);
    }

    [DllImport("user32.dll")]
    static extern bool EnableWindow(IntPtr window, bool enable);

    // Disables the form under the dialog as ShowDialog and Win32's DialogBox do, which leaves its controls enabled
    // themselves. The dialog is shown without ShowDialog, which would take the foreground, so the app stays in the background.
    void OpenConfirm()
    {
        ConfirmForm confirm = new ConfirmForm();
        confirm.FormClosed += delegate { EnableWindow(Handle, true); };
        EnableWindow(Handle, false);
        confirm.Show(this);
    }

    void OpenControls()
    {
        if (controls == null || controls.IsDisposed)
        {
            controls = new ControlsForm();
        }
        controls.Show();
    }
}

/// <summary>The second window: one control per capability, and a status line.</summary>
class ControlsForm : QuietForm
{
    readonly Label status = new Label();

    public ControlsForm()
    {
        Text = "Controls";
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(360, 520);
        StartPosition = FormStartPosition.Manual;
        Location = new Point(660, 200);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;

        status.Name = "controls-status";
        status.Text = "Nothing yet";
        status.Width = 320;

        ListBox items = new ListBox();
        items.Name = "items";
        items.AccessibleName = "Items";
        items.Width = 300;
        items.Height = 120;
        for (int index = 1; index <= 40; index++) items.Items.Add("Item " + index);
        items.SelectedIndexChanged += delegate { if (items.SelectedItem != null) status.Text = "Selected " + items.SelectedItem; };

        TextBox note = new TextBox();
        note.Name = "note";
        note.AccessibleName = "Note";
        note.Width = 260;
        note.KeyDown += delegate (object sender, KeyEventArgs e)
        {
            if (e.KeyCode != Keys.Enter) return;
            status.Text = "Submitted: " + note.Text;
            e.SuppressKeyPress = true;
        };

        Button options = new Button();
        options.Name = "options";
        options.Text = "Options";
        options.AutoSize = true;
        ContextMenuStrip menu = new ContextMenuStrip();
        foreach (string title in new[] { "Copy", "Paste" })
        {
            string chosen = title;
            menu.Items.Add(chosen, null, delegate { status.Text = "Chose " + chosen; });
        }
        menu.Opened += delegate { status.Text = "Context menu opened"; };
        options.ContextMenuStrip = menu;

        TrackBar volume = new TrackBar();
        volume.Name = "volume";
        volume.AccessibleName = "Volume";
        volume.Minimum = 0;
        volume.Maximum = 100;
        volume.TickFrequency = 10;
        volume.Value = 50;
        volume.Width = 260;
        volume.ValueChanged += delegate { status.Text = "Volume " + volume.Value; };

        Button disabled = new Button();
        disabled.Name = "disabled";
        disabled.Text = "Disabled";
        disabled.AutoSize = true;
        disabled.Enabled = false;

        ComboBox fontSize = new ComboBox();
        fontSize.Name = "font-size";
        fontSize.AccessibleName = "Font size";
        fontSize.DropDownStyle = ComboBoxStyle.DropDown;
        fontSize.Items.AddRange(new object[] { "9", "12", "18", "24" });
        fontSize.Text = "12";
        fontSize.Width = 140;
        fontSize.SelectedIndexChanged += delegate { if (fontSize.SelectedItem != null) status.Text = "Font size " + fontSize.SelectedItem; };

        FlowLayoutPanel stack = Column();
        stack.Controls.AddRange(new Control[] { items, note, options, fontSize, volume, disabled, status });
        Controls.Add(stack);
    }
}

/// <summary>The dialog "Confirm..." opens over the sign-in form; OK closes it.</summary>
class ConfirmForm : QuietForm
{
    public ConfirmForm()
    {
        Text = "Confirm";
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(240, 100);
        StartPosition = FormStartPosition.Manual;
        Location = new Point(660, 200);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;

        Button ok = new Button();
        ok.Name = "confirm-ok";
        ok.Text = "OK";
        ok.AutoSize = true;
        ok.Click += delegate { Close(); };

        FlowLayoutPanel stack = Column();
        stack.Controls.Add(ok);
        Controls.Add(stack);
    }
}

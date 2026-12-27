/**
 * Sections of the Settings tab of a coil: the UD3's settings grouped by what a user is trying to do, independent of
 * their order in the UD3's list (flash). A setting goes to the first section whose names or prefixes match; unknown
 * ones (newer firmware) go to "Other", so a new setting never disappears.
 */
export interface SettingSection {
    id: string;
    title: string;
    // Bootstrap icon name
    icon: string;
    // One line, in plain words
    description: string;
    names?: string[];
    prefixes?: string[];
    // Sub-headings for sections with many settings: settings that belong together, in reading order. Settings of
    // the section that are in no group come last (under "More")
    groups?: SettingGroup[];
}

export interface SettingGroup {
    title: string;
    names?: string[];
    prefixes?: string[];
}

export const OTHER_SECTION: SettingSection = {
    description: 'Settings this version of Teslaterm doesn\'t know yet, with the UD3\'s own texts.',
    icon: 'three-dots',
    id: 'other',
    title: 'Other',
};

export const UD3_SETTING_SECTIONS: SettingSection[] = [
    {
        description: 'The coil\'s resonant frequency, and the frequency sweep that finds it.',
        icon: 'bullseye',
        id: 'tuning',
        groups: [
            {names: ['start_freq'], title: 'Resonant frequency'},
            {names: ['tune_start', 'tune_end', 'tune_pw', 'tune_delay', 'autotune_s'], prefixes: ['tune_'],
                title: 'Tuning sweep'},
        ],
        names: ['start_freq', 'tune_start', 'tune_end', 'tune_pw', 'tune_delay', 'autotune_s'],
        prefixes: ['tune_'],
        title: 'Tuning',
    },
    {
        description: 'How each pulse starts, and when the UD3 follows the coil\'s own oscillation.',
        icon: 'arrow-repeat',
        id: 'feedback',
        names: ['start_cycles', 'lead_time', 'min_fb_current', 'max_fb_errors'],
        title: 'Feedback and pulse start',
    },
    {
        description: 'What the coil may never exceed (ontime, pulse rate, duty, primary current), and soft start.',
        groups: [
            {names: ['max_tr_pw', 'max_tr_prf', 'max_tr_duty'], title: 'Pulse limits'},
            {names: ['max_tr_current', 'min_tr_current'], title: 'Primary current'},
            {names: ['softstart_current', 'softstart_time'], prefixes: ['softstart_'], title: 'Soft start'},
        ],
        icon: 'shield-check',
        id: 'limits',
        names: ['max_tr_pw', 'max_tr_prf', 'max_tr_duty', 'max_tr_current', 'min_tr_current', 'softstart_current',
            'softstart_time', 'max_inst_i', 'max_therm_i', 'max_dc_curr', 'max_const_i', 'max_fault_i'],
        prefixes: ['max_tr_', 'min_tr_'],
        title: 'Limits and protection',
    },
    {
        description: 'Turns loud music down smoothly instead of cutting notes at the duty limit.',
        icon: 'soundwave',
        id: 'compressor',
        names: ['comp_on', 'comp_attac', 'comp_sustain', 'comp_release', 'comp_dutyOffset'],
        prefixes: ['comp_'],
        title: 'Duty compressor',
    },
    {
        description: 'Keeps the current drawn from the wall socket below what your breaker or fuse allows.',
        icon: 'plug',
        id: 'grid',
        names: ['grid_fuse', 'grid_breaker', 'grid_supply', 'grid_margin', 'grid_form'],
        prefixes: ['grid_'],
        title: 'Mains breaker limiter',
    },
    {
        description: 'Timing between pulses and the input for an external interrupter.',
        icon: 'lightning-charge',
        id: 'interrupter',
        names: ['offtime', 'minDutyOffset', 'min_music_pw', 'ena_ext_int'],
        title: 'Interrupter',
    },
    {
        description: 'How notes are played: glide (portamento) and the synthesizer.',
        icon: 'music-note-beamed',
        id: 'music',
        names: ['midi_volumescale', 'porta_max', 'porta_mode', 'synth', 'synth_filter', 'vol_mod'],
        prefixes: ['porta_', 'sid_'],
        title: 'Music and sound',
    },
    {
        description: 'Where this coil stands between left and right, so panned tracks play louder on the nearer coil.',
        icon: 'distribute-horizontal',
        id: 'stereo',
        names: ['stereo_pos', 'stereo_width', 'stereo_slope'],
        prefixes: ['stereo_'],
        title: 'Stereo placement',
    },
    {
        description: 'For QCW coils, which fire long, ramped pulses.',
        icon: 'graph-up-arrow',
        id: 'qcw',
        names: ['qcw_coil', 'max_qcw_pw', 'max_qcw_duty', 'max_qcw_current'],
        prefixes: ['max_qcw_', 'qcw_'],
        title: 'QCW',
    },
    {
        description: 'The current transformers: they have to match your hardware, or every current limit is off.',
        groups: [
            {names: ['ct1_ratio', 'ct1_burden', 'prim_rms_tau'], prefixes: ['ct1_'],
                title: 'Primary current (feedback CT)'},
            {names: ['ct2_type', 'ct2_ratio', 'ct2_burden', 'ct2_current', 'ct2_voltage', 'ct2_offset'],
                prefixes: ['ct2_'], title: 'Bus current'},
        ],
        icon: 'speedometer2',
        id: 'current',
        names: ['ct1_ratio', 'ct1_burden', 'ct2_type', 'ct2_ratio', 'ct2_burden', 'ct2_current', 'ct2_voltage',
            'ct2_offset', 'prim_rms_tau'],
        prefixes: ['ct1_', 'ct2_', 'ct3_'],
        title: 'Current measurement',
    },
    {
        description: 'Temperature limits, the fan and the temperature sensors.',
        groups: [
            {names: ['temp1_max', 'temp1_setpoint'], prefixes: ['temp1_'], title: 'Sensor 1 and fan'},
            {names: ['temp2_max', 'temp2_setpoint', 'temp2_mode'], prefixes: ['temp2_'], title: 'Sensor 2'},
            {names: ['pid_temp_mode', 'pid_temp_set', 'pid_temp_p', 'pid_temp_i'], prefixes: ['pid_temp_'],
                title: 'Fan speed control'},
            {names: ['ntc_b', 'ntc_r25', 'ntc_idac'], prefixes: ['ntc_'], title: 'Sensor type (NTC)'},
        ],
        icon: 'thermometer-half',
        id: 'temperature',
        names: ['temp1_max', 'temp1_setpoint', 'temp2_max', 'temp2_setpoint', 'temp2_mode', 'pid_temp_mode',
            'pid_temp_set', 'pid_temp_p', 'pid_temp_i', 'ntc_b', 'ntc_r25', 'ntc_idac'],
        prefixes: ['temp1_', 'temp2_', 'pid_temp_', 'ntc_'],
        title: 'Temperature and fan',
    },
    {
        description: 'How the bus capacitors are charged and how the bus voltage is measured.',
        icon: 'battery-charging',
        id: 'bus',
        names: ['ps_scheme', 'charge_delay', 'charge_timeout', 'r_bus', 'r_top', 'autostart', 'batt_lockout_v', 'slr_fswitch',
            'slr_vbus', 'pid_curr_p', 'pid_curr_i'],
        title: 'Bus and charging',
    },
    {
        description: 'The coil\'s name, the serial port, and what the coil does when the connection is lost (watchdog).',
        groups: [
            {names: ['ud_name'], title: 'Name'},
            {names: ['watchdog', 'watchdog_timeout'], title: 'Watchdog'},
            {names: ['baudrate', 'ivo_uart', 'min_enable'], title: 'Serial port'},
            {names: ['eth_hw', 'ssid', 'passwd'], prefixes: ['ip_'], title: 'Network'},
        ],
        icon: 'hdd-network',
        id: 'comms',
        names: ['ud_name', 'watchdog', 'watchdog_timeout', 'baudrate', 'ivo_uart', 'min_enable', 'eth_hw', 'ssid',
            'passwd'],
        prefixes: ['ip_'],
        title: 'Name and connection',
    },
    {
        description: 'Board revision, gate drive voltage and extra hardware, set once for your board.',
        icon: 'cpu',
        id: 'hardware',
        names: ['hw_rev', 'vdrive', 'uvlo_analog', 'd_factor', 'pca9685', 'ivo_led', 'hwGauge_cfg'],
        title: 'Hardware',
    },
    {
        description: 'Which measurements the UD3 sends for the gauges and charts.',
        icon: 'bar-chart',
        id: 'telemetry',
        prefixes: ['tele_'],
        title: 'Telemetry',
    },
];

export const ALL_SETTING_SECTIONS = [...UD3_SETTING_SECTIONS, OTHER_SECTION];

export interface SettingInfo {
    // Plain name; the UD3's own name stays visible next to it
    label: string;
    unit?: string;
    // Hover explanation for beginners
    hint: string;
    // 'switch': a 0/1 setting shown as a switch (Off = 0, On = 1), if the UD3's range really is 0..1
    kind?: 'switch';
    // The values of a setting that picks one of a few things, as the UD3's help text and code name them
    choices?: Array<{value: number, label: string}>;
}

const HALT_NOTE = ' (halts the coil briefly when sent).';
const WATCHDOG_KILL = 'Stop with kill bit';
// Watchdog 1 in firmware with watchdog_soft: an orderly disconnect sets the kill bit too
export const WATCHDOG_KILL_HINT_SOFT = 'Link silence or disconnecting stops the coil with the kill bit until kill reset.';

/** Plain names, units and hover hints of the settings Teslaterm knows. Settings a UD3 doesn't have aren't shown. */
export const UD3_SETTING_LABELS: {[name: string]: SettingInfo} = {
    // Tuning
    start_freq: {
        hint: 'Drive frequency for the first cycles of each pulse, set to the coil\'s resonance' + HALT_NOTE,
        label: 'Resonant frequency',
        unit: 'kHz',
    },
    tune_start: {hint: 'Where the tuning sweep starts.', label: 'Sweep start', unit: 'kHz'},
    tune_end: {hint: 'Where the tuning sweep ends.', label: 'Sweep end', unit: 'kHz'},
    tune_pw: {hint: 'Ontime of each test pulse of the tuning sweep.', label: 'Sweep pulse ontime', unit: 'µs'},
    tune_delay: {hint: 'Pause between the test pulses of the tuning sweep.', label: 'Sweep pause between pulses',
        unit: 'ms'},
    autotune_s: {
        hint: 'Test pulses averaged at each sweep frequency: more is smoother but slower.',
        label: 'Sweep pulses per frequency',
    },
    // Feedback
    start_cycles: {
        hint: 'Cycles driven at the start frequency before the feedback takes over' + HALT_NOTE,
        label: 'Start cycles',
    },
    lead_time: {
        hint: 'How early the bridge switches before the current zero crossing' + HALT_NOTE,
        label: 'Lead time',
        unit: 'ns',
    },
    min_fb_current: {
        hint: 'Primary current at which the UD3 switches to the feedback' + HALT_NOTE,
        label: 'Feedback switch-over current',
        unit: 'A',
    },
    max_fb_errors: {
        hint: 'Feedback errors per second that stop the coil with a fault (0 = off).',
        label: 'Max feedback errors',
        unit: '/s',
    },
    // Limits
    max_tr_pw: {
        hint: 'Longest ontime of one pulse' + HALT_NOTE,
        label: 'Max ontime',
        unit: 'µs',
    },
    max_tr_prf: {hint: 'Highest pulse rate (interrupter frequency)' + HALT_NOTE, label: 'Max pulse rate', unit: 'Hz'},
    max_tr_duty: {
        hint: 'Highest share of the time the coil may be on' + HALT_NOTE,
        label: 'Max duty cycle',
        unit: '%',
    },
    max_tr_current: {
        hint: 'The UD3 ends a pulse when the primary current reaches this.',
        label: 'Max primary current',
        unit: 'A',
    },
    min_tr_current: {
        hint: 'Primary current limit at the lowest volume' + HALT_NOTE,
        label: 'Min primary current',
        unit: 'A',
    },
    softstart_current: {
        hint: 'Lower current limit at the start of each pulse (0 = soft start off).',
        label: 'Soft start current (0 = off)',
        unit: 'A',
    },
    softstart_time: {
        hint: 'How long each pulse keeps the soft start current limit.',
        label: 'Soft start time',
        unit: 'µs',
    },
    // Duty compressor
    comp_on: {
        hint: 'Switches the duty compressor on or off.',
        kind: 'switch',
        label: 'Compressor on',
    },
    comp_attac: {
        hint: 'How fast the compressor turns down while the duty is above the limit.',
        label: 'Attack',
    },
    comp_sustain: {
        hint: 'How long the duty must stay below the limit before the compressor turns up again.',
        label: 'Hold',
        unit: '×10 ms',
    },
    comp_release: {
        hint: 'How fast the compressor turns back up.',
        label: 'Release',
    },
    comp_dutyOffset: {
        hint: 'Hard duty limit as a multiple of the max duty cycle (64 = ×1).',
        label: 'Headroom',
        unit: '/64',
    },
    // Mains breaker limiter
    grid_fuse: {
        hint: 'Rated current of the breaker or fuse the coil is plugged into (0 = limiter off).',
        label: 'Breaker rating',
        unit: 'A',
    },
    grid_breaker: {
        choices: [
            {label: 'A (IEC 60898)', value: 0}, {label: 'B (IEC 60898)', value: 1}, {label: 'C (IEC 60898)', value: 2},
            {label: 'D (IEC 60898)', value: 3}, {label: 'US (UL 489)', value: 4},
        ],
        hint: 'The letter in front of the breaker\'s rating (B16 is type B).',
        label: 'Breaker type',
    },
    grid_supply: {
        choices: [
            {label: 'Single phase', value: 0}, {label: 'Single phase, voltage doubler', value: 1},
            {label: 'Three phase', value: 2},
        ],
        hint: 'How the coil\'s rectifier is connected to the mains.',
        label: 'Supply',
    },
    grid_margin: {
        hint: 'Share of the breaker rating above which the UD3 makes the coil quieter.',
        label: 'Continuous limit',
        unit: '%',
    },
    grid_form: {
        hint: 'How much more the rectifier\'s pulsed current heats the breaker (0 = typical value).',
        label: 'Form factor',
    },
    // Interrupter
    offtime: {
        hint: 'Shortest pause after a pulse before the next one may start' + HALT_NOTE,
        label: 'Min pause between pulses',
        unit: 'µs',
    },
    minDutyOffset: {
        hint: 'Shortest ontime a note starts with, in percent of the max ontime.',
        label: 'Min note ontime',
        unit: '%',
    },
    // Only firmware with the shortest music pulse lists it
    min_music_pw: {
        hint: 'Shortest pulse a sounding note may have, so high notes stay audible (0 = off).',
        label: 'Min note pulse',
        unit: 'µs',
    },
    ena_ext_int: {
        choices: [{label: 'Off', value: 0}, {label: 'On', value: 1}, {label: 'On, inverted', value: 2}],
        hint: 'Lets an external interrupter (a signal on the UD3\'s interrupter input) fire the coil.',
        label: 'External interrupter input',
    },
    // Music and sound
    midi_volumescale: {
        hint: 'Lifts all MIDI notes; 100 = no boost.',
        label: 'MIDI volume boost',
        unit: '%',
    },
    porta_max: {
        hint: 'How long a glide takes at the maximum glide time (MIDI CC 5 = 127).',
        label: 'Max glide time',
        unit: 'ms',
    },
    porta_mode: {
        hint: 'On: only notes that closely follow the previous note glide.',
        kind: 'switch',
        label: 'Glide only connected notes',
    },
    // Stereo
    stereo_pos: {
        hint: 'Where the coil stands in the stereo field (64 = centre).',
        label: 'Position',
    },
    stereo_width: {
        hint: 'How far around the position tracks still play at full volume.',
        label: 'Width',
        unit: 'steps',
    },
    stereo_slope: {
        hint: 'How quickly the volume falls off outside the width.',
        label: 'Slope',
    },
    // QCW
    qcw_coil: {
        hint: 'On for a QCW coil, to show the QCW controls (after a UD3 restart).',
        kind: 'switch',
        label: 'This is a QCW coil',
    },
    max_qcw_pw: {hint: 'Longest QCW pulse' + HALT_NOTE, label: 'Max QCW pulse length', unit: 'ms'},
    max_qcw_duty: {hint: 'Highest share of the time a QCW coil may be on' + HALT_NOTE, label: 'Max QCW duty cycle',
        unit: '%'},
    max_qcw_current: {hint: 'The UD3 ends a QCW pulse when the primary current reaches this.',
        label: 'Max QCW primary current', unit: 'A'},
    // Current measurement
    ct1_ratio: {
        hint: 'Turns of the feedback current transformer around the primary lead.',
        label: 'Feedback CT turns',
        unit: 'turns',
    },
    ct1_burden: {
        hint: 'Burden resistor of the feedback CT; a wrong value makes all current limits wrong.',
        label: 'Feedback CT burden',
        unit: 'Ω',
    },
    ct2_type: {
        choices: [{label: 'Current transformer', value: 0}, {label: 'Sensor with a voltage output', value: 1}],
        hint: 'What measures the bus current: a current transformer or a voltage-output sensor' + HALT_NOTE,
        label: 'Bus current sensor',
    },
    ct2_ratio: {hint: 'Turns of the bus current transformer (CT2)' + HALT_NOTE, label: 'Bus CT turns', unit: 'turns'},
    ct2_burden: {hint: 'Burden resistor of the bus CT' + HALT_NOTE, label: 'Bus CT burden', unit: 'Ω'},
    ct2_current: {
        hint: 'Current at which the bus current sensor gives its rated voltage' + HALT_NOTE,
        label: 'Bus sensor current',
        unit: 'A',
    },
    ct2_voltage: {hint: 'Bus current sensor: its output voltage at the sensor current above' + HALT_NOTE,
        label: 'Bus sensor voltage', unit: 'V'},
    ct2_offset: {hint: 'Bus current sensor: its output voltage at zero current' + HALT_NOTE,
        label: 'Bus sensor offset', unit: 'V'},
    prim_rms_tau: {
        hint: 'Time over which the "primary RMS current" measurement is averaged.',
        label: 'Primary RMS averaging time',
        unit: 's',
    },
    // Temperature
    temp1_max: {hint: 'The coil stops above this temperature of sensor 1.', label: 'Max temperature 1', unit: '°C'},
    temp1_setpoint: {hint: 'The fan switches on above this temperature of sensor 1.', label: 'Fan on at',
        unit: '°C'},
    temp2_max: {hint: 'The coil stops above this temperature of sensor 2.', label: 'Max temperature 2', unit: '°C'},
    temp2_setpoint: {hint: 'Temperature of sensor 2 at which the output below switches (0 = off).',
        label: 'Sensor 2 switches at', unit: '°C'},
    temp2_mode: {
        choices: [{label: 'Nothing', value: 0}, {label: 'The fan', value: 1}, {label: 'Relay 3', value: 3},
            {label: 'Relay 4', value: 4}],
        hint: 'What sensor 2 switches when it is above its switching temperature.',
        label: 'Sensor 2 switches',
    },
    pid_temp_mode: {
        choices: [{label: 'Off', value: 0}, {label: 'Output 3 from sensor 1', value: 1},
            {label: 'Output 4 from sensor 1', value: 2}, {label: 'Output 3 from sensor 2', value: 3},
            {label: 'Output 4 from sensor 2', value: 4}],
        hint: 'Drives a PWM output so the chosen sensor stays at the target temperature.',
        label: 'Fan speed control',
    },
    pid_temp_set: {hint: 'The temperature the fan speed control aims for.', label: 'Fan control target', unit: '°C'},
    pid_temp_p: {hint: 'Proportional gain of the fan speed control.', label: 'Fan control P'},
    pid_temp_i: {hint: 'Integral gain of the fan speed control.', label: 'Fan control I'},
    ntc_b: {hint: 'Beta value of the temperature sensors (NTC), from their data sheet.', label: 'NTC beta', unit: 'K'},
    ntc_r25: {hint: 'Resistance of the temperature sensors (NTC) at 25 °C.', label: 'NTC resistance at 25 °C',
        unit: 'kΩ'},
    ntc_idac: {hint: 'The measuring current through the temperature sensors, as measured on your board.',
        label: 'NTC measuring current', unit: 'µA'},
    // Bus and charging
    ps_scheme: {
        choices: [
            {label: 'Battery, direct', value: 0}, {label: 'Battery with boost converter (SLR)', value: 1},
            {label: 'Mains with precharge relay', value: 2}, {label: 'Mains, two voltage measurements', value: 3},
            {label: 'Mains without relay', value: 4}, {label: 'Mains, precharge with a fixed delay', value: 5},
        ],
        hint: 'How the bus is supplied and charged, as your coil is wired' + HALT_NOTE,
        label: 'Power supply scheme',
    },
    charge_delay: {
        hint: 'How long the charge relay waits before it bridges the precharge resistors' + HALT_NOTE,
        label: 'Charge delay',
        unit: 'ms',
    },
    charge_timeout: {
        hint: 'Stops charging if the bus is still below 20 V after this time (0 = check off).',
        label: 'Charge timeout',
        unit: 's',
    },
    r_bus: {hint: 'Series resistor of the bus voltage measurement.',
        label: 'Bus voltage divider resistor', unit: 'kΩ'},
    autostart: {
        hint: 'Lets the UD3 run without Teslaterm: bus on by itself, faults cleared after a wait.',
        kind: 'switch',
        label: 'Autostart',
    },
    // Name and connection
    ud_name: {
        hint: 'Coil name shown in Teslaterm and on the X-Touch.',
        label: 'Coil name',
    },
    // What 0 means depends on the firmware and on other settings: see settingInfo
    watchdog: {
        choices: [{label: WATCHDOG_KILL, value: 1}, {label: 'Off', value: 0}],
        hint: 'What the coil does when the link to Teslaterm is silent for the watchdog timeout.',
        label: 'Watchdog',
    },
    watchdog_timeout: {
        hint: 'How long the link may be silent before the watchdog acts.',
        label: 'Watchdog timeout',
        unit: 'ms',
    },
    baudrate: {
        hint: 'Speed of the UD3\'s serial port; it must match the connected adapter.',
        label: 'Serial baud rate',
        unit: 'baud',
    },
    ivo_uart: {
        choices: [{label: 'Not inverted', value: 0}, {label: 'TX inverted', value: 1}, {label: 'RX inverted', value: 10},
            {label: 'RX and TX inverted', value: 11}],
        hint: 'Inverts the serial port signals, as some fibre optic adapters need.',
        label: 'Serial port inversion',
    },
    // Hardware
    hw_rev: {
        choices: [{label: '3.0 to 3.1a', value: 0}, {label: '3.1b', value: 1}, {label: '3.1c', value: 2}],
        hint: 'The revision printed on your UD3 board' + HALT_NOTE,
        label: 'Board revision',
    },
    vdrive: {hint: 'Supply voltage of the gate drive (boards from revision 3.1b)' + HALT_NOTE,
        label: 'Gate drive voltage', unit: 'V'},
    uvlo_analog: {
        hint: 'The coil stops below this gate drive voltage (0 = use the driver\'s own signal).',
        label: 'Gate drive undervoltage limit',
        unit: 'V',
    },
    pca9685: {hint: 'On when a PCA9685 PWM board is connected to the UD3.', kind: 'switch',
        label: 'PCA9685 PWM board'},
    ivo_led: {hint: 'Inverts the LED outputs.', kind: 'switch', label: 'Invert the LEDs'},
};

/** The section a setting belongs to (OTHER_SECTION for unknown ones) */
export function settingSection(name: string): SettingSection {
    return UD3_SETTING_SECTIONS.find((section) => section.names?.includes(name)) ??
        UD3_SETTING_SECTIONS.find((section) => section.prefixes?.some((prefix) => name.startsWith(prefix))) ??
        OTHER_SECTION;
}

/**
 * The settings of a section (already in the section's order) under its sub-headings. A section without groups, or
 * with settings in only one of them, is one run without a heading (title undefined).
 */
export function groupSettings<T extends {name: string}>(section: SettingSection, settings: T[]):
    Array<{title: string | undefined, settings: T[]}> {
    if (!section.groups) {
        return [{settings, title: undefined}];
    }
    const groupOf = (name: string) => section.groups.find((group) => group.names?.includes(name)) ??
        section.groups.find((group) => group.prefixes?.some((prefix) => name.startsWith(prefix)));
    const result = section.groups.map((group) => ({
        settings: settings.filter((s) => groupOf(s.name) === group)
            .sort((a, b) => compareSettingNames(group, a.name, b.name)),
        title: group.title,
    }));
    result.push({settings: settings.filter((s) => groupOf(s.name) === undefined), title: 'More'});
    const filled = result.filter((group) => group.settings.length > 0);
    return filled.length > 1 ? filled : [{settings, title: undefined}];
}

/** What the texts of some settings depend on: the coil's firmware and the values of other settings */
export interface SettingContext {
    // UD3 firmware with the feature watchdog_soft
    watchdogSoft: boolean;
    // The value of a setting as shown (with changes not sent yet); undefined if the UD3 doesn't have it
    value: (name: string) => string | undefined;
}

/**
 * Name, choices and hover hint of a setting for the coil at hand. The watchdog's value 0 means "no watchdog" in older
 * firmware; in firmware with watchdog_soft it pauses the output until the link is back, and only switches the watchdog
 * off in the stand-alone driver mode (autostart on and the external interrupter input on). With watchdog_soft, 1 also
 * sets the kill bit on an orderly disconnect.
 */
export function settingInfo(name: string, context: SettingContext): SettingInfo | undefined {
    const info = UD3_SETTING_LABELS[name];
    if (name === 'watchdog') {
        const standAlone = Number(context.value('autostart')) === 1 && Number(context.value('ena_ext_int')) > 0;
        const off = !context.watchdogSoft ?
            {hint: 'No watchdog: the coil keeps running when the link is lost.', label: 'Off'} :
            standAlone ?
                {hint: 'The watchdog is off: the coil keeps running without a host.', label: 'Off (stand-alone driver)'} :
                {
                    hint: 'Link silence pauses the output; it resumes when the link is back, and the external input ' +
                        'stays on.',
                    label: 'Pause until the link is back',
                };
        return {
            ...info,
            choices: [{label: WATCHDOG_KILL, value: 1}, {label: off.label, value: 0}],
            hint: Number(context.value(name)) === 0 ? off.hint : context.watchdogSoft ? WATCHDOG_KILL_HINT_SOFT :
                'Link silence for the timeout stops the coil with the kill bit; it stays off until kill reset.',
        };
    } else if (name === 'watchdog_timeout') {
        return {
            ...info,
            hint: context.watchdogSoft ? 'How long the link may be silent before the watchdog acts; a change counts at once.' :
                'How long the link may be silent before the watchdog acts; a change counts after a restart of the UD3.',
        };
    }
    return info;
}

/** Order inside a section: as listed in the section, then alphabetical (ignoring case) */
export function compareSettingNames(section: {names?: string[]}, a: string, b: string) {
    const indexA = section.names?.indexOf(a) ?? -1;
    const indexB = section.names?.indexOf(b) ?? -1;
    if (indexA >= 0 || indexB >= 0) {
        return (indexA < 0 ? Infinity : indexA) - (indexB < 0 ? Infinity : indexB);
    }
    return a.localeCompare(b, 'en', {sensitivity: 'base'});
}

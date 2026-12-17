## ADDED Requirements

### Requirement: Report desktop message evidence for a bounded window

The replay SHALL validate the exact selected conversation label and a requested whole-minute window of up to one hour. It SHALL report the bounds observed through the desktop UI and distinguish complete visible coverage from gaps in that evidence. The capture time SHALL refer to the read that supplied the newest visible rows of one contiguous observation. Advancing the capture time requires a new contiguous observation of the window.

#### Scenario: The newest visible activity predates the requested window

- **WHEN** the selected conversation is verified at its latest position and the reading reaches a minute before the start of the window
- **THEN** the report states that zero messages were visible in the window and attributes its coverage to the desktop read

#### Scenario: The observation does not establish coverage or readable text

- **WHEN** the reading lacks a verified boundary or a potentially relevant message cannot be read
- **THEN** the report marks the coverage partial and distinguishes unreadable evidence from uncertain window membership

#### Scenario: Timed rows establish window membership for untimed text

- **WHEN** the surrounding evidence places an untimed readable row entirely inside the window
- **THEN** the report includes its text with an unknown exact time and cites its original row number

### Requirement: Compare observations without collapsing identical message rows

The replay SHALL report appended rows only when verified observations of the same conversation and window can be compared by an ordered prefix. It SHALL preserve distinct occurrences of identical text in the latest observation.

#### Scenario: A second identical message arrives

- **WHEN** the latest verified observation adds an identical row after the prior rows
- **THEN** the report retains both occurrences and marks the appended row as newly observed

#### Scenario: The prior rows are missing or changed

- **WHEN** the in-window rows of the previous observation are not a prefix of the latest observation
- **THEN** the replay marks the comparison uncertain and preserves the latest evidence for review

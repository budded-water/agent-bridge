## ADDED Requirements

### Requirement: Bounded first owner publication

The Bridge SHALL timestamp the native grant and allow up to 30 seconds for its owner marker during steady polling. The first launch authority check after marker publication SHALL serialize with expiration of an unpublished grant.

#### Scenario: Worker stops before publishing the owner

- **WHEN** a grant has exceeded its startup window and its owner marker is still absent
- **THEN** the Bridge SHALL retain the existing grant and project protection with outcome unknown
- **AND** a late owner denied at publication SHALL create zero native turns and SHALL preserve the inspected recovery requirement
- **AND** a repair goal with zero attempts SHALL close without consuming an attempt or releasing the guard
- **AND** publishing a zero-attempt repair checkpoint SHALL require current launch authority after reading the goal
- **AND** subsequent work SHALL require the existing inspected recovery when effects remain uncertain

### Requirement: Exact terminal Hub reconciliation before grant

The gateway SHALL inspect scheduled requests using the retained authenticated source event and its exact expected rule and run. It SHALL persist the terminal Hub state and the known unstarted disposition only when its admission transaction confirms that no native grant exists.

#### Scenario: Hub ends work before a Worker acquires authority

- **WHEN** the matching Hub run is terminal and the request has no native grant
- **THEN** the request SHALL leave the actionable queue and retain its original event, run and terminal disposition for history
- **AND** recovery diagnostics SHALL exclude that history from remaining blocked work
- **AND** later deliveries or assignments SHALL create zero native turns for that request, and only the retained exact run SHALL receive the known-unstarted Worker receipt
- **AND** an unstarted verification or repair SHALL be closed with zero verification or repair runs
- **AND** the terminal task projection and its specific owner notice SHALL commit atomically
- **AND** rollback SHALL require that terminal notice and its delivery to have drained

#### Scenario: A grant races with the terminal observation

- **WHEN** a Worker has committed its native grant before terminal confirmation is applied
- **THEN** the Bridge SHALL preserve the native recovery path and project protection

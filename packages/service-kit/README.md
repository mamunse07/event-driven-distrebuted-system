# @shopflow/service-kit

Extracted in Part 6 when the third service (product-service) needed the same code — the rule of three.

Allowed here: logging, lifecycle/shutdown, request context, JWT verification, problem+json errors.
**Never** here: domain models, business rules, DTOs, anything a single team owns.

Changes must be backward compatible: every service upgrades on its own schedule.

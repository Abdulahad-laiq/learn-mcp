Live /mcp URL: https://learn-mcp-step-05.nafees-banquet123.workers.dev/mcp

# Step 05 notes: relational databases and normal forms with Neon

## What changed from step 4

- **Neon Postgres is the business database.** The Worker connects with node-postgres (`pg`) through `src/db.ts`: one `Client` per request, an `error` listener on every Client (a dropped connection is logged rather than crashing the request), and the connection always closed at the end. Nothing is kept in memory between requests.
- **D1 still holds sign-in data only** (Better Auth, companies, roles), in its own database `learn-mcp-step-05-auth`.
- **The notes are gone.** The KV notes tools, the `note://` resources, the `summarize_notes` prompt and the `NOTES` binding (steps 2 to 4) were replaced by sales data. Step 04 still has them, live, for grading.

## Branches and commands

One Neon project, `learn-mcp`, with one branch per step, so a later migration never breaks a step that is still being graded:

| Branch | Used by |
| --- | --- |
| `main` | empty; the parent of each test run's throwaway branch |
| `step-05` | the deployed `learn-mcp-step-05` Worker |
| `step-05-dev` | `npm run dev`, and for trying things out |

| Command | What it does |
| --- | --- |
| `npm run db:pg:migrate` | applies `db/migrations/` to the dev branch (`DATABASE_URL` in `.dev.vars`) |
| `npm run db:pg:migrate:step` | the same, on the `step-05` branch (connection string fetched by `neonctl`, never saved) |
| `npm run db:seed -- --email you@example.com` | copies the demo sales into your company on the dev branch |
| `npm run db:seed:step -- --email you@example.com` | the same, on the `step-05` branch |
| `npm test` | creates a throwaway Neon branch, migrates it, runs the tests in the Workers runtime, deletes the branch |

The migration runner (`scripts/migrate.ts`) applies each numbered file once, in order, each in its own transaction, and records it in `schema_migrations` with a checksum. It stops if a file that already ran has been edited: changes go in a new file.

## The flat spreadsheet and its anomalies (migration 0001)

`staging.flat_sales` is the client's spreadsheet as exported: 470 rows (one per order line) across 245 orders, December 2025 to November 2026, every column text, the customer's and the product's details typed again on every row. Querying it showed all three anomalies:

- **Update anomaly.** Al-Madina Traders appears with **Karachi** on 16 rows and **Hyderabad** on 20: they moved, and only new rows say so. Fixing it meant updating 36 rows for one fact. Gulberg Superstore also has two emails, and one Black Tea row is filed under Grocery.
- **Insert anomaly.** A new product (Green Tea 250g) can only be recorded as a fake order line with no order, which then counts as one of 471 "order lines".
- **Delete anomaly.** Deleting order SO-2005 (Sunrise Mart's only order, and the only honey sale) leaves 0 rows for Sunrise Mart and 0 for Pure Honey: their email, city and price are gone.

## Normalizing, one form at a time

### First normal form (migration 0002)

**Rule.** Each cell holds one value, each column has one type, there are no repeating groups, and a key identifies each row.

**What broke it.** `product_name`, `category`, `unit_price` and `quantity` held lists on four rows, such as `'Bath Soap 6-pack, Shampoo 400ml, Laundry Detergent 1kg'` with `'720.00, 890.00, 620.00'` and `'5, 4, 6'`. All the cells were text, so a quantity could be `'12 bags'`. The only key was the spreadsheet's row number, which says nothing about the sale.

**Fix.** `staging.sales_1nf`: one typed row per product per order, keyed by `(org_id, order_no, product_name)`. The lists are split side by side with `unnest()`, so the second product keeps the second price and quantity. 470 rows became 475.

### Second normal form (migration 0003)

**Rule.** Be in 1NF, and every non-key column depends on the *whole* key, not on part of it.

**What broke it.** With the key `(org_id, order_no, product_name)`:
- `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `order_no` alone, so every line of an order repeated them.
- `category` depends on `product_name` alone, so every sale of a product repeated it (and one tea row got it wrong).
- Only `unit_price` and `quantity` depend on the whole key.

**Fix.** One table per part of the key: `staging.orders_2nf (org_id, order_no)`, `staging.products_2nf (org_id, product_name)` and `staging.order_lines_2nf (org_id, order_no, product_name)`. Where copies disagreed, the migration decided once: a product's category is the one most of its rows use (Black Tea: Beverages), and its catalog price is the price of its most recent sale.

### Third normal form (migration 0004)

**Rule.** Be in 2NF, and no non-key column depends on another non-key column: every fact depends on the key, the whole key, and nothing but the key.

**What broke it.**
- In `orders_2nf`, `customer_email` and `customer_city` depend on `customer_name`, which is not the key (`order_no` is). A customer's city was still stored once per order, so Al-Madina Traders still had two.
- In `products_2nf`, `category` is a name typed on every product. A category is a thing of its own: renaming one should be one change, and anything we later store about it (a description, a tax rate) would depend on the category, not the product.

**Fix.** The five tables the server uses, in the `public` schema: `categories`, `customers`, `products`, `orders` and `order_items`. Customer details were settled once: a city changes over time, so the latest order's city wins (Hyderabad); an email that differs on one row is a typo, so the one most rows use wins (`accounts@`).

The result has 5 categories, 11 customers, 13 products, 245 orders and 475 order lines, and its total revenue (7,353,830.00) matches the spreadsheet's exactly. The three anomalies are gone: a city is one row to update, a product or customer can exist before its first sale, and deleting an order deletes only its lines.

### The copy we keep on purpose

`order_items.unit_price` looks like a copy of `products.list_price`, which 3NF would remove. We keep it on purpose because it is a different fact: the price *this order paid*. Rice went from 2,100 to 2,250 in March. The catalog now says 2,250, but the order lines still say 2,100 for the orders placed before March. Without the copy, every price change would rewrite past invoices and last year's revenue.

## The company in every key (book lesson 19.7)

Every row has an `org_id`, the company from the verified sign-in in step 4, and it is part of every key:

- primary keys are `(org_id, customer_id)`, `(org_id, order_id)` and so on;
- every foreign key includes it, for example `orders (org_id, customer_id) REFERENCES customers (org_id, customer_id)`.

So an order can only point at a customer *of the same company*. A bug that mixed IDs from two companies would be refused by Postgres (`23503 foreign_key_violation`), and a test proves it. Names and order numbers are unique per company (`UNIQUE (org_id, name)`), not globally, so two companies can each have an order `SO-1001`.

Other constraints: `NOT NULL` on every column; `CHECK` that quantities are above 0, prices are 0 or more, names aren't blank and emails look like emails; `UNIQUE` customer names and emails, product names, category names and order numbers within a company.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "has"
    products ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE per company"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name "UNIQUE per company"
        text email "UNIQUE per company"
        text city
    }
    products {
        text org_id PK
        int product_id PK
        int category_id FK
        text name "UNIQUE per company"
        numeric list_price "today's catalog price"
    }
    orders {
        text org_id PK
        int order_id PK
        text order_no "UNIQUE per company"
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        int order_id PK
        int product_id PK
        int quantity "CHECK > 0"
        numeric unit_price "price paid: the copy on purpose"
    }
```

Every foreign key includes `org_id`. For example, `products (org_id, category_id)` points at `categories (org_id, category_id)`.

## The tools

Three read-only tools (`readOnlyHint: true`), each reading only the caller's company (`org_id` from the verified token, always `$1`). None of them accepts SQL, a table name or a company: the model picks from fixed lists.

- **describe_schema**: each table's columns, primary key, foreign keys, UNIQUE and CHECK rules, read live from Postgres's catalog, plus how many rows the caller's company has. It returns no data rows.
- **answer_business_question**: ten named questions, each one fixed, parameterized SQL in `src/sales/questions.ts`: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `price_changes`, `inactive_customers`, `unsold_products` and `sales_by_weekday`. The optional `from`, `to` and `limit` go to Postgres as parameters.
- **compare_designs**: asks one question (`customer_details`, `product_categories`, `revenue_by_category` or `product_prices`) of both `staging.flat_sales` and the normalized tables, and names the anomaly behind each difference.

The tests check the answers against figures worked out a different way (from `staging.sales_1nf`), and check that a company with no sales sees nothing of another company's.

## Sample data in your own company

The sample belongs to the demo company `org_demo_stockroom`, which nobody can sign in to. The tools only read rows for the company in your token, so after you sign up on the deployed server and create your company, run `npm run db:seed:step -- --email <your sign-in email>`. It finds your company in D1 and calls `staging.copy_demo_sales()` (migration 0005). That copies every table by name and order number. Running it again copies nothing.

## Practice questions

I answered all ten practice questions and checked my answers against the key.

## Reflection

- **What I learned:** why each fact belongs in one place. Seeing the update, insert and delete anomalies in the flat spreadsheet made 1NF, 2NF and 3NF concrete, and putting the company into every primary and foreign key means Postgres itself refuses a link to another company's row. I also learned why `unit_price` stays on each order line as a copy on purpose.
- **What was hard and how I got past it:** deciding which copy wins when the spreadsheet contradicts itself (a customer who moved, an email typo, a mis-filed category), and getting pg to connect from the Workers runtime. I settled the first with a rule for each kind of fact (latest for a change, majority for a typo), and the second by dropping channel binding from the connection string and giving tests a longer timeout for the round trip to Neon.
- **What I will learn next on my own:** how row-level security and a connector role without `BYPASSRLS` enforce the same per-company rule in step 6, and how Hyperdrive changes the way the Worker connects to Neon.

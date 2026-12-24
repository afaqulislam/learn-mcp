-- 001_staging_flat_sales.sql
-- Step 05: Messy one-year sales spreadsheet loaded into staging.flat_sales.
-- Demonstrates 1NF violations (multiple products in one cell), repeated customer/product facts,
-- and realistic inconsistencies (e.g., customer city drift and catalog price drift).

create schema if not exists staging;

create table if not exists staging.flat_sales (
  row_id integer primary key,
  org_id text not null,
  order_id text not null,
  order_date date not null,
  order_status text not null,
  customer_id text not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  -- Multi-value cell on select rows intentionally breaks 1NF.
  product_ids text not null,
  product_names text not null,
  category_ids text not null,
  category_names text not null,
  quantities text not null,
  unit_prices text not null,
  catalog_prices text not null
);

insert into staging.flat_sales (
  row_id, org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_ids, product_names, category_ids, category_names,
  quantities, unit_prices, catalog_prices
) values
  -- January 2026
  (1,  'demo-org', 'ORD-1001', '2026-01-05', 'paid',      'CUST-001', 'Alice Chen',    'alice@northstar.example',   'Lahore',    'PROD-001', 'Thermal Label Printer',    'CAT-01', 'Hardware',    '2', '189.00', '189.00'),
  (2,  'demo-org', 'ORD-1001', '2026-01-05', 'paid',      'CUST-001', 'Alice Chen',    'alice@northstar.example',   'Lahore',    'PROD-002', 'Shipping Labels (1000)',   'CAT-02', 'Consumables', '10','18.50',  '18.50'),
  (3,  'demo-org', 'ORD-1002', '2026-01-18', 'paid',      'CUST-002', 'Bilal Ahmed',   'bilal@indusmart.example',   'Karachi',   'PROD-003', 'USB Barcode Scanner',      'CAT-01', 'Hardware',    '3', '74.00',  '74.00'),
  -- February 2026 (1NF VIOLATION: two products in one row!)
  (4,  'demo-org', 'ORD-1003', '2026-02-03', 'shipped',   'CUST-003', 'Clara Diaz',    'clara@crescent.example',    'Islamabad', 'PROD-004,PROD-005', 'Packing Tape (6-pack),Corrugated Boxes (50)', 'CAT-02,CAT-03', 'Consumables,Packaging', '5,4', '14.00,42.00', '14.00,42.00'),
  (5,  'demo-org', 'ORD-1004', '2026-02-20', 'paid',      'CUST-004', 'David Park',    'david@summitgoods.example', 'Lahore',    'PROD-006', 'Inventory Pro (Monthly)',  'CAT-04', 'Software',    '1', '120.00', '120.00'),
  -- March 2026
  (6,  'demo-org', 'ORD-1005', '2026-03-08', 'paid',      'CUST-001', 'Alice Chen',    'alice@northstar.example',   'Lahore',    'PROD-002', 'Shipping Labels (1000)',   'CAT-02', 'Consumables', '20','18.50',  '18.50'),
  (7,  'demo-org', 'ORD-1006', '2026-03-22', 'cancelled', 'CUST-005', 'Elena Novak',   'elena@harbor.example',      'Karachi',   'PROD-007', 'Handheld Stock Terminal',  'CAT-01', 'Hardware',    '1', '340.00', '340.00'),
  -- April 2026
  (8,  'demo-org', 'ORD-1007', '2026-04-04', 'paid',      'CUST-002', 'Bilal Ahmed',   'bilal@indusmart.example',   'Karachi',   'PROD-001', 'Thermal Label Printer',    'CAT-01', 'Hardware',    '1', '189.00', '189.00'),
  (9,  'demo-org', 'ORD-1008', '2026-04-17', 'shipped',   'CUST-006', 'Farhan Siddiqui','farhan@metroretail.example','Faisalabad','PROD-005', 'Corrugated Boxes (50)',   'CAT-03', 'Packaging',   '6', '42.00',  '42.00'),
  -- May 2026 (1NF VIOLATION: two products in one row!)
  (10, 'demo-org', 'ORD-1009', '2026-05-09', 'paid',      'CUST-004', 'David Park',    'david@summitgoods.example', 'Lahore',    'PROD-001,PROD-003', 'Thermal Label Printer,USB Barcode Scanner', 'CAT-01,CAT-01', 'Hardware,Hardware', '1,2', '199.00,74.00', '199.00,74.00'),
  (11, 'demo-org', 'ORD-1010', '2026-05-25', 'paid',      'CUST-003', 'Clara Diaz',    'clara@crescent.example',    'Islamabad', 'PROD-006', 'Inventory Pro (Monthly)',  'CAT-04', 'Software',    '2', '120.00', '120.00'),
  -- June 2026 (UPDATE ANOMALY: Alice Chen's city changed to Karachi here, while older rows still say Lahore!)
  (12, 'demo-org', 'ORD-1011', '2026-06-06', 'paid',      'CUST-001', 'Alice Chen',    'alice@northstar.example',   'Karachi',   'PROD-001', 'Thermal Label Printer',    'CAT-01', 'Hardware',    '3', '199.00', '199.00'),
  (13, 'demo-org', 'ORD-1012', '2026-06-19', 'shipped',   'CUST-005', 'Elena Novak',   'elena@harbor.example',      'Karachi',   'PROD-004', 'Packing Tape (6-pack)',    'CAT-02', 'Consumables', '12','14.00',  '14.00'),
  -- July 2026
  (14, 'demo-org', 'ORD-1013', '2026-07-02', 'paid',      'CUST-006', 'Farhan Siddiqui','farhan@metroretail.example','Faisalabad','PROD-007', 'Handheld Stock Terminal', 'CAT-01', 'Hardware',    '2', '340.00', '340.00'),
  (15, 'demo-org', 'ORD-1014', '2026-07-21', 'paid',      'CUST-002', 'Bilal Ahmed',   'bilal@indusmart.example',   'Karachi',   'PROD-008', 'Bubble Wrap Roll (100m)',  'CAT-03', 'Packaging',   '8', '26.00',  '26.00'),
  -- August 2026
  (16, 'demo-org', 'ORD-1015', '2026-08-11', 'paid',      'CUST-003', 'Clara Diaz',    'clara@crescent.example',    'Islamabad', 'PROD-002', 'Shipping Labels (1000)',   'CAT-02', 'Consumables', '15','19.50',  '19.50'),
  (17, 'demo-org', 'ORD-1016', '2026-08-27', 'pending',   'CUST-004', 'David Park',    'david@summitgoods.example', 'Lahore',    'PROD-005', 'Corrugated Boxes (50)',    'CAT-03', 'Packaging',   '5', '42.00',  '42.00'),
  -- September 2026 (1NF VIOLATION: two products in one row!)
  (18, 'demo-org', 'ORD-1017', '2026-09-07', 'paid',      'CUST-001', 'Alice Chen',    'alice@northstar.example',   'Karachi',   'PROD-006,PROD-002', 'Inventory Pro (Monthly),Shipping Labels (1000)', 'CAT-04,CAT-02', 'Software,Consumables', '1,10', '120.00,19.50', '120.00,19.50'),
  (19, 'demo-org', 'ORD-1018', '2026-09-23', 'paid',      'CUST-005', 'Elena Novak',   'elena@harbor.example',      'Karachi',   'PROD-003', 'USB Barcode Scanner',      'CAT-01', 'Hardware',    '4', '74.00',  '74.00'),
  -- October 2026
  (20, 'demo-org', 'ORD-1019', '2026-10-05', 'shipped',   'CUST-002', 'Bilal Ahmed',   'bilal@indusmart.example',   'Karachi',   'PROD-007', 'Handheld Stock Terminal',  'CAT-01', 'Hardware',    '1', '340.00', '340.00'),
  (21, 'demo-org', 'ORD-1020', '2026-10-19', 'paid',      'CUST-006', 'Farhan Siddiqui','farhan@metroretail.example','Faisalabad','PROD-004', 'Packing Tape (6-pack)',   'CAT-02', 'Consumables', '10','14.00',  '14.00'),
  -- November 2026
  (22, 'demo-org', 'ORD-1021', '2026-11-04', 'paid',      'CUST-004', 'David Park',    'david@summitgoods.example', 'Lahore',    'PROD-008', 'Bubble Wrap Roll (100m)',  'CAT-03', 'Packaging',   '10','26.00',  '26.00'),
  (23, 'demo-org', 'ORD-1022', '2026-11-18', 'paid',      'CUST-003', 'Clara Diaz',    'clara@crescent.example',    'Islamabad', 'PROD-001', 'Thermal Label Printer',    'CAT-01', 'Hardware',    '2', '199.00', '199.00'),
  -- December 2026
  (24, 'demo-org', 'ORD-1023', '2026-12-02', 'paid',      'CUST-001', 'Alice Chen',    'alice@northstar.example',   'Karachi',   'PROD-005', 'Corrugated Boxes (50)',    'CAT-03', 'Packaging',   '8', '42.00',  '42.00'),
  (25, 'demo-org', 'ORD-1024', '2026-12-09', 'paid',      'CUST-005', 'Elena Novak',   'elena@harbor.example',      'Karachi',   'PROD-006', 'Inventory Pro (Monthly)',  'CAT-04', 'Software',    '3', '120.00', '120.00')
on conflict (row_id) do nothing;

GRANT INSERT(db_id,vendor_no,vendor_name), UPDATE(vendor_name), DELETE ON pilot_import.vendors TO hubit_inventory_write;
GRANT INSERT(db_id,branch_no,branch_name), UPDATE(branch_name), DELETE ON pilot_import.branches TO hubit_inventory_write;
GRANT INSERT(db_id,status_no,descr), UPDATE(descr), DELETE ON pilot_import.status TO hubit_inventory_write;
GRANT INSERT(db_id,loc_no,descr), UPDATE(descr), DELETE ON pilot_import.locations TO hubit_inventory_write;
GRANT INSERT(db_id,ci_type,type_no,type_name), UPDATE(type_name), DELETE ON pilot_import.ci_types TO hubit_inventory_write;
GRANT UPDATE(model_name,type_no,vendor_no), DELETE ON pilot_import.ci_models TO hubit_inventory_write;
GRANT INSERT(db_id,loc_no,branch_no), DELETE ON pilot_import.loc_branch TO hubit_inventory_write;

INSERT IGNORE INTO breeds (PetType,BreedName) VALUES
  ('Dog','Labrador Retriever'),
  ('Dog','Golden Retriever'),
  ('Dog','French Bulldog'),
  ('Dog','German Shepherd'),
  ('Dog','Mixed breed'),
  ('Dog','Poodle'),
  ('Cat','Persian'),
  ('Cat','British Shorthair'),
  ('Cat','Siamese'),
  ('Cat','Domestic Shorthair');

INSERT IGNORE INTO vaccines (VaccineName) VALUES
  ('Rabies'),('DHPP'),('FVRCP'),('Leptospirosis'),('Rabies titre test'),('Bordetella');

INSERT IGNORE INTO breedvaccines (BreedId,VaccineId)
SELECT b.BreedId,v.VaccineId
FROM breeds b CROSS JOIN vaccines v
WHERE (b.BreedName='Labrador Retriever' AND v.VaccineName IN ('Rabies','DHPP'))
   OR (b.BreedName='Golden Retriever' AND v.VaccineName IN ('Rabies','DHPP'))
   OR (b.BreedName='Poodle' AND v.VaccineName IN ('Rabies','DHPP'))
   OR (b.BreedName='Domestic Shorthair' AND v.VaccineName IN ('Rabies','FVRCP'))
   OR (b.BreedName='Persian' AND v.VaccineName IN ('Rabies','FVRCP'));

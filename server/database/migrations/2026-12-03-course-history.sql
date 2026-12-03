-- Histórico dos cursos de anos anteriores (importado do WordPress): um registo por aluno, curso e ano, só com o que interessa guardar: a nota do teste e a
-- conclusão (certificado). Os cursos de anos anteriores deixam de existir como cursos; só o ano atual tem cursos e atividade reais.
-- `id_course_certificate` é o modelo do certificado e `course_name` o nome que vai nele; `completed_at` é a data original da conclusão.
-- Aditiva: só cria uma tabela. Sem ela a app funciona na mesma, só sem a secção "Histórico".
CREATE TABLE IF NOT EXISTS `course_history` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `id_user` int(11) NOT NULL,
  `id_lang` int(11) DEFAULT NULL,
  `id_course_certificate` int(11) DEFAULT NULL,
  `course_name` varchar(255) NOT NULL,
  `test_title` varchar(255) DEFAULT NULL,
  `year` smallint(6) NOT NULL,
  `score` int(11) DEFAULT NULL,
  `total` int(11) DEFAULT NULL,
  `percentage` decimal(5,2) DEFAULT NULL,
  `passed` tinyint(4) NOT NULL DEFAULT 0,
  `attempts` int(11) NOT NULL DEFAULT 0,
  `completed_at` datetime DEFAULT NULL,
  `is_deleted` tinyint(4) NOT NULL DEFAULT 0,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  KEY `idx_course_history_user_year` (`id_user`, `year`),
  CONSTRAINT `fk_course_history_user` FOREIGN KEY (`id_user`) REFERENCES `user` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

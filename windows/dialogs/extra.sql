-- Один запрос на строку, только латиница: msibuild не принимает в запросах другие буквы.
-- Иконка на рабочем столе ставится, только если отмечена галочка.
UPDATE `Component` SET `Condition` = 'DESKTOPICON = 1' WHERE `Component` = 'DesktopShortcut'
-- wixl не заносит DESKTOPICON в список сам, а без этого ответ может не дойти до установки.
UPDATE `Property` SET `Value` = 'DESKTOPICON;WIX_DOWNGRADE_DETECTED;WIX_UPGRADE_DETECTED' WHERE `Property` = 'SecureCustomProperties'
-- Шрифт окон и окно ошибок.
INSERT INTO `Property` (`Property`, `Value`) VALUES ('DefaultUIFont', 'Normal')
INSERT INTO `Property` (`Property`, `Value`) VALUES ('ErrorDialog', 'ErrorDlg')
-- Порядок окон. Отрицательные номера: успех, отмена, ошибка.
INSERT INTO `InstallUISequence` (`Action`, `Condition`, `Sequence`) VALUES ('StartDlg', 'NOT Installed', 1230)
INSERT INTO `InstallUISequence` (`Action`, `Condition`, `Sequence`) VALUES ('RepairDlg', 'Installed AND NOT Preselected AND NOT RESUME', 1240)
INSERT INTO `InstallUISequence` (`Action`, `Condition`, `Sequence`) VALUES ('ProgressDlg', '', 1280)
INSERT INTO `InstallUISequence` (`Action`, `Condition`, `Sequence`) VALUES ('DoneDlg', '', -1)
INSERT INTO `InstallUISequence` (`Action`, `Condition`, `Sequence`) VALUES ('CancelDlg', '', -2)
INSERT INTO `InstallUISequence` (`Action`, `Condition`, `Sequence`) VALUES ('FailDlg', '', -3)
-- Токены стираются при новой установке и при удалении. 3 означает «в обоих случаях».
INSERT INTO `RemoveFile` (`FileKey`, `Component_`, `FileName`, `DirProperty`, `InstallMode`) VALUES ('Tokens', 'Program', 'tokens.dat', 'TOKENSDIR', 3)
